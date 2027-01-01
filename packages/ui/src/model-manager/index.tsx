import { composing } from '../dialog'
import { SettingsDialog } from '../SettingsDialog'
import { useEffect, useRef, useState } from 'react'
import { Cloud, Laptop, SlidersHorizontal } from 'lucide-react'
import type {
  ConversationModel,
  ModelDraft,
  ModelEntry,
  ModelPanel,
  ModelChange,
  SessionInfo,
  ReasoningSettings,
} from '@aria/contracts'
import { api, ApiError, localCore, message, session } from '../api'
import { checkDraft, listDrafts, removeDraft, saveDraft, reasoningSettings, type LocalDraft } from '../model-drafts'
import { isLocal, localProblem, localSelection, testLocal } from '../local-model'
import { ModelPicker, type PickerControl } from '../ModelPicker'
import { outdatedEfforts } from '../ModelCatalog'
import { defaultLabel } from '../new-chat-model'
import { modelName } from '../local-response'
import '../models.css'
import { assistantName, draftOf, formatLabel, probeError, type PendingChange } from './shared'
import { Routing } from './Routing'
import { ModelConfirm } from './ModelConfirm'
import { ModelEditor } from './ModelEditor'
import { LocalModels } from './LocalModels'
import { hasNativeSettings } from '../desktop-settings'
import { ConnectionGrants } from '../DeviceConnection'
import { ModelTransfer } from './ModelTransfer'
import { exportModel } from './transfer'
import { ModelHistory, ServerModels } from './ServerModels'

export { probeError } from './shared'

const sections = [
  { id: 'local', name: '本机直连', Icon: Laptop },
  { id: 'server', name: '服务端模型', Icon: Cloud },
  { id: 'defaults', name: '默认设置', Icon: SlidersHorizontal },
] as const
const root = (url: string) => url.trim().replace(/\/+$/, '')
type Section = (typeof sections)[number]['id']

export function ModelManager({
  onSession,
  currentModel,
  picker,
  hidden,
  codex,
  chooseModel,
  localChanged,
  info,
  children,
}: {
  onSession: (s: SessionInfo) => void
  currentModel: ConversationModel | undefined
  picker: PickerControl
  hidden: boolean
  codex: boolean
  chooseModel: (id: string) => void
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
  const [testedId, setTestedId] = useState<string>()
  const [editing, setEditing] = useState<LocalDraft>()
  const [efforts, setEfforts] = useState(new Map<string, ReasoningSettings>())
  const [models, setModels] = useState<string[]>([])
  const [transfer, setTransfer] = useState<string>()
  const [pending, setPending] = useState<PendingChange>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const top = useRef<HTMLDivElement>(null)
  const scroll = () =>
    requestAnimationFrame(() => {
      if (top.current && !top.current.hidden) top.current.closest('.space-scroll')?.scrollTo({ top: 0 })
    })
  const reset = () => {
    setTestedId(undefined)
    setTransfer(undefined)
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
  const initialized = useRef(false)
  useEffect(() => {
    if (!hidden && !initialized.current) {
      initialized.current = true
      void load()
    }
  }, [hidden])
  useEffect(() => {
    if (hidden || (!draft && !pending && transfer === undefined)) return
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        composing(event) ||
        event.repeat ||
        event.defaultPrevented ||
        document.querySelector('dialog:modal')
      )
        return
      event.preventDefault()
      if (busy) return
      if (pending) setPending(undefined)
      else reset()
      scroll()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [hidden, !!draft, !!pending, transfer, busy])
  const current = panel?.profiles.find((p) => p.id === draft?.id)
  const original = editing?.profile
  const sameProxy = !!original && original.proxy === draft?.proxy
  const localKey =
    sameProxy && original.format === draft?.format && root(original.baseUrl) === root(draft.baseUrl)
      ? original.apiKey
      : undefined
  const localAuth = sameProxy ? original.proxyAuth : undefined
  const savedOrigin = original && URL.parse(original.baseUrl)?.origin
  const canTryResponses =
    (original?.format === 'openai' || original?.format === 'openai-responses') &&
    draft?.format === 'openai-responses' &&
    (original.format !== draft.format || original.baseUrl !== draft.baseUrl) &&
    !original.proxy &&
    !draft.proxy &&
    !!original.apiKey &&
    !!savedOrigin &&
    URL.parse(draft.baseUrl)?.origin === savedOrigin
  const canPrepareResponses =
    original?.format === 'openai' &&
    draft?.format === original.format &&
    !!original.apiKey &&
    !original.proxy &&
    !draft.proxy &&
    original.baseUrl === draft.baseUrl &&
    !!savedOrigin
  function prepareResponses() {
    if (!canPrepareResponses || !draft) return
    const base = draft.baseUrl.replace(/\/+$/, '')
    patch({ format: 'openai-responses', baseUrl: base.endsWith('/v1') ? base : base + '/v1', apiKey: '' })
  }
  async function tryResponses() {
    const apiKey = draft?.apiKey || editing?.profile.apiKey
    if (!editing || !draft || !canTryResponses || !apiKey) return
    setBusy(true)
    setError('')
    setStatus('正在从本机测试 ' + formatLabel(draft.format) + '…')
    try {
      const { reasoningEffort: _, reasoning: __, ...trial } = draft
      await testLocal(editing, { ...trial, apiKey, ...efforts.get(draft.model.trim()) })
      setStatus(formatLabel(draft.format) + ' · 本机直连正常，编辑未保存')
    } catch (e) {
      setStatus('')
      setError(message(e))
    } finally {
      scroll()
      setBusy(false)
    }
  }
  const ask = (action: PendingChange) => {
    setPending(action)
    setStatus('')
    setError('')
    scroll()
  }
  async function saveLocal(profile: ModelDraft, config: ModelPanel) {
    setBusy(true)
    setError('')
    try {
      const { reasoningEffort: _, reasoning: __, ...connection } = profile
      const clean = {
        ...connection,
        ...efforts.get(profile.model.trim()),
        apiKey: profile.apiKey || localKey || '',
        proxyAuth: profile.proxyAuth === null ? null : profile.proxyAuth || localAuth || '',
        name: profile.name.trim(),
        model: profile.model.trim(),
        baseUrl: profile.baseUrl.trim(),
        proxy: profile.proxy.trim(),
      }
      if (!clean.name || !modelName(clean.model)) throw Error('请填写有效的提供方名称和默认模型。')
      for (const address of [clean.baseUrl, clean.proxy].filter(Boolean)) {
        if (!URL.canParse(address)) throw Error('请填写完整的 HTTP 或 HTTPS 地址。')
        const url = new URL(address)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
          throw Error('地址只支持 HTTP 或 HTTPS，请移除认证信息、查询参数和片段。')
      }
      if (drafts.some((d) => d.localId !== editing?.localId && d.profile.name === clean.name))
        throw Error('本机已有同名模型，请换一个名称。')
      const item = await saveDraft(clean, config.revision, editing, { models, efforts })
      const [conflict] = outdatedEfforts(clean, models, efforts)
      setDrafts([item, ...drafts.filter((d) => d.localId !== item.localId)])
      reset()
      setSection('local')
      if (editing && localSelection(editing, currentModel?.id)) localChanged()
      if (conflict) setError('已保存到本地。' + conflict + ' 的原推理强度已保留，使用前请重新选择或调整模型设置。')
      else setStatus(localProblem(clean) ? '已保存到本地。' + localProblem(clean) : '已保存到本地，可直接用于会话。')
      scroll()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function confirm(action: PendingChange, config: ModelPanel) {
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
      if (localCore) throw Error('桌面端仅支持本机配置。')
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
          setError('发布成功，本机副本已变化或无法更新。请重新打开模型设置核对。')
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
    if (!draft) return
    const changedRoot = delta.baseUrl !== undefined && root(delta.baseUrl) !== root(draft.baseUrl)
    const changedFormat = delta.format && delta.format !== draft.format
    if (changedRoot || (changedFormat && (draft.format === 'anthropic') !== (delta.format === 'anthropic')))
      setModels([])
    if (changedRoot || changedFormat) setEfforts(new Map())
    else if (
      (delta.apiKey !== undefined && delta.apiKey !== draft.apiKey) ||
      (delta.anthropicVersion !== undefined && delta.anthropicVersion !== draft.anthropicVersion)
    ) {
      // A new account or API version can advertise different controls.
      setEfforts((previous) => {
        const next = new Map(previous)
        for (const [model, settings] of previous) {
          const { reasoning, ...choice } = settings
          if (reasoning?.provider)
            next.set(model, reasoning.override ? { ...choice, reasoning: { override: reasoning.override } } : choice)
        }
        return next
      })
    }
    setDraft({ ...draft, ...delta, ...(changedRoot && { apiKey: '' }) })
    setStatus('')
    setError('')
  }
  async function probeLocal(item: LocalDraft) {
    setBusy(true)
    setError('')
    setTestedId(undefined)
    setStatus('正在从本机测试连接…')
    try {
      await testLocal(item)
      setTestedId(item.localId)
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
    if (local?.profile.format === 'codex') {
      // Start a separate draft without inheriting credentials, publication or model bindings.
      const { name, baseUrl, model, contextWindow, maxOutputTokens } = local.profile
      setDraft({
        ...draftOf(),
        name: name.slice(0, 59) + ' · 直连',
        baseUrl,
        model,
        contextWindow,
        maxOutputTokens,
        format: 'openai-responses',
      })
      setModels(local.models?.map((m) => m.model) ?? [])
      setStatus('原配置保留。请核对接口格式和地址，重新填写密钥并测试连接。保存后需在对话中选择新入口。')
      scroll()
      return
    }
    setEditing(local)
    const saved = new Map<string, ReasoningSettings>()
    for (const m of local ? [local.profile, ...(local.models ?? [])] : p ? [p] : [])
      if (m.reasoningEffort || m.reasoning) saved.set(m.model, reasoningSettings(m))
    setEfforts(saved)
    setModels(local?.models?.map((m) => m.model) ?? [])
    if (!localCore && local?.profile.id && !panel?.profiles.some((p) => p.id === local.profile.id)) {
      const { id, ...copy } = local.profile
      setDraft({ ...copy, apiKey: '', proxyAuth: copy.proxyAuth === null ? null : '' })
      setStatus('原服务端入口已删除，保存后可作为新入口发布。')
    } else
      setDraft(
        local ? { ...local.profile, apiKey: '', proxyAuth: local.profile.proxyAuth === null ? null : '' } : draftOf(p),
      )
    scroll()
  }
  function showTransfer(item?: LocalDraft) {
    reset()
    try {
      setTransfer(item ? exportModel(item.profile) : '')
    } catch (e) {
      setError(message(e))
    }
    scroll()
  }
  const firstModel =
    localCore &&
    !codex &&
    currentModel?.profile !== 'unavailable' &&
    !currentModel?.model &&
    !info.model &&
    drafts.length === 1 &&
    drafts[0]
  const guidance =
    firstModel &&
    !draft &&
    !pending &&
    transfer === undefined &&
    !busy &&
    !error &&
    !localProblem(firstModel.profile) &&
    (picker.saved?.binding && localSelection(firstModel, picker.saved.binding)
      ? '默认模型只对新对话生效。要继续当前草稿，请点「用于当前会话」，再确认「选用模型」。'
      : picker.saved
        ? null
        : testedId === firstModel.localId
          ? '下一步，打开「设置新对话默认模型」，选择刚测试的模型。也可以只用于当前会话。'
          : '下一步，点击「测试连接」。如果系统询问是否允许连接，请先核对服务地址。测试不会发送对话草稿。')
  const feedback = (
    <>
      {error && <p role="alert">{error}</p>}
      {(status || guidance) && (
        <p role="status">
          {status}
          {status && guidance && ' '}
          {guidance}
        </p>
      )}
    </>
  )
  const creating = draft && !editing && !current
  const editor = draft && panel && (
    <ModelEditor
      draft={draft}
      editing={editing}
      current={current}
      localKey={localKey}
      localAuth={localAuth}
      panel={panel}
      busy={busy}
      feedback={feedback}
      efforts={efforts}
      setEfforts={setEfforts}
      models={models}
      setModels={setModels}
      patch={patch}
      saveLocal={saveLocal}
      tryResponses={tryResponses}
      prepareResponses={prepareResponses}
      cancel={() => {
        reset()
        scroll()
      }}
      canTryResponses={canTryResponses}
      canPrepareResponses={canPrepareResponses}
      currentModel={currentModel}
    />
  )
  return (
    <div className="model-manager" ref={top} hidden={hidden}>
      {!panel ? (
        <>
          {feedback}
          {busy ? <p>正在加载…</p> : <button onClick={() => void load()}>重新加载</button>}
        </>
      ) : transfer !== undefined ? (
        <ModelTransfer
          text={transfer}
          cancel={reset}
          preview={(profile) => {
            reset()
            setDraft(profile)
            setStatus('导入预览。请核对 API 根地址后再填写密钥，保存到本地将创建独立入口。')
            scroll()
          }}
        />
      ) : draft && !creating ? (
        editor
      ) : (
        <>
          {codex ? (
            <p>当前使用 Codex。可在模型选择器中设置直连模型作为新对话默认值。已绑定的会话保留原配置。</p>
          ) : (
            (!localCore ||
              currentModel?.model ||
              currentModel?.profile === 'unavailable' ||
              info.model ||
              drafts.length > 0) && (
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
            )
          )}
          <ModelPicker
            control={picker}
            defaults
            fallback={defaultLabel(panel, drafts, picker.saved)}
            disabled={busy || hidden}
            active={false}
          />
          {!localCore && (
            <nav className="model-tabs" aria-label="模型设置分类">
              {sections.map(({ id, name, Icon }) => (
                <button
                  key={id}
                  type="button"
                  disabled={busy}
                  aria-current={section === id ? 'page' : undefined}
                  onClick={() => {
                    if (section !== id) switchTo(id)
                  }}
                >
                  <Icon />
                  {name}
                </button>
              ))}
            </nav>
          )}
          {!creating && feedback}
          {section === 'local' && (
            <LocalModels
              drafts={drafts}
              panel={panel}
              busy={busy}
              codex={codex}
              currentModel={currentModel}
              add={() => edit()}
              probe={(item) => void probeLocal(item)}
              use={chooseModel}
              publish={localCore ? undefined : (item) => ask({ kind: 'publish', item })}
              edit={(item) => edit(undefined, item)}
              remove={(item) => ask({ kind: 'discard', item })}
              transfer={showTransfer}
            />
          )}
          {!hidden && hasNativeSettings() && <ConnectionGrants />}
          {!localCore && section === 'server' && (
            <ServerModels
              panel={panel}
              busy={busy}
              currentModel={currentModel}
              drafts={drafts}
              use={chooseModel}
              test={(p, revision) => void test(p, revision)}
              edit={edit}
              remove={(p) => ask({ kind: 'delete', id: p.id, revision: panel.revision, confirm: true })}
              defaults={() => switchTo('defaults')}
            />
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
          {!localCore && section === 'server' && <ModelHistory history={panel.history} />}
        </>
      )}
      {!hidden && pending && panel && (
        <ModelConfirm
          pending={pending}
          panel={panel}
          busy={busy}
          currentModel={currentModel}
          confirm={confirm}
          cancel={() => setPending(undefined)}
          update={setPending}
        />
      )}
      {!hidden && creating && (
        <SettingsDialog title="新增模型" busy={busy} close={reset}>
          {editor}
        </SettingsDialog>
      )}
    </div>
  )
}
