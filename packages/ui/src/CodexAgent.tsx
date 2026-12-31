import { type ConnectionIssue, Feedback, guardPaste, retryDelay, terminalReadError } from './chat/Feedback'
import { HistoryRow } from './chat/HistoryRow'
import { composing } from './dialog'
import { codexName } from '@aria/contracts/codex-profile'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import {
  Star,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  Terminal,
  Check,
  ExternalLink,
  GitFork,
  ImagePlus,
  ScanSearch,
  Shrink,
  FolderOpen,
  FolderCheck,
  LoaderCircle,
  MessageCircle,
  Ellipsis,
  Plus,
  Square,
  Puzzle,
  X,
} from 'lucide-react'
import { HandoffDialog } from './handoff/HandoffDialog'
import { HandoffBanner } from './handoff/HandoffBanner'
import { ModelPicker, type PickerControl } from './ModelPicker'
import { codexChoice } from './model-options'
import { modelPreferences } from './chat/source'
import { effortHint, ResourcePanel, type ResourceTab } from './CodexResources'
import { codexRequestEffort } from '@aria/contracts/reasoning'
import type {
  AgentSkill,
  CodexProfile,
  CodexSettings,
  CodexModelDisplay,
  CodexApproval,
  CodexProject,
  CodexSnapshot,
  CodexSummary,
  DeviceStatus,
  FileScopeChange,
  WriteAction,
  PermissionAction,
} from '@aria/contracts'
import { api, ApiError, message } from './api'
import { MemoryReferences, MemoryBadge, PendingItems, type Personal } from './plugins/memory'
import { MessageActions, useMessageActions } from './chat/MessageActions'
import { Entry } from './chat/Entry'
import { Welcome } from './Welcome'
import { ScenarioPrompts } from './chat/ChatWelcome'
import { CalendarCard } from './CalendarCard'
import { Approval as DeviceApproval } from './Devices'
import { DirectoryPicker, FilePluginNotice, type FilePlugins } from './DirectoryPicker'
import { useTrace } from './trace/useTrace'
import { codexPending, pendingId } from './trace/pending'
import { ExecutionResults } from './trace/ExecutionResults'
import { HandoffHistory } from './handoff/HandoffHistory'
import { blockedPermission, inChat } from './trace/codex-chat'
import { HistoryActions, type HistoryControls } from './chat/HistoryActions'
import { QuickMenu } from './QuickMenu'
import './codex-agent.css'

const states = {
  idle: '等待输入',
  starting: '正在启动',
  running: '处理中',
  stopping: '正在停止',
  interrupted: '已中断',
  failed: '未完成',
  completed: '已完成',
}
function statusLabel(s: CodexSummary) {
  if (s.waiting) return '等待你的确认'
  return states[s.status]
}
function AgentProgress({
  activeNetworkRetries,
  snapshot,
  inspect,
  timing,
}: {
  snapshot: CodexSnapshot
  activeNetworkRetries: number | undefined
  inspect: () => void
  timing: () => void
}) {
  const clock = snapshot.waiting
    ? undefined
    : snapshot.entries.findLast((e) => e.id === snapshot.runId && e.kind === 'user')?.timing
  const last = clock?.lastProgress
  const wait = snapshot.status === 'running' && !snapshot.waiting ? snapshot.modelWait : undefined
  const [now, setNow] = useState(Date.now)
  const since = wait?.since ?? clock?.submitted
  useEffect(() => {
    if (since == null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [since])
  const retry = wait && activeNetworkRetries
  const seconds = wait ? Math.max(0, Math.floor((now - wait.since) / 1000)) : 0
  const slow = seconds >= 60
  const label = retry
    ? '连接中断，正在重试 · 第 ' + retry + ' 次'
    : wait
      ? slow
        ? '暂未收到模型响应'
        : '等待模型响应'
      : snapshot.status === 'starting'
        ? '正在启动 Codex'
        : statusLabel(snapshot)
  return (
    <div className={'agent-state' + (retry || slow ? ' agent-delay' : '')}>
      <LoaderCircle className="spin" aria-hidden="true" />
      <div>
        <span role="status">{label}</span>
        {wait && <span> · 已等待 {seconds} 秒</span>}
        {clock && (
          <div className="agent-delay-actions">
            <button type="button" onClick={timing}>
              本轮耗时 {Math.max(0, Math.floor((now - clock.submitted) / 1000))} 秒
            </button>
            {last != null && <span>最后进展 {Math.max(0, Math.floor((now - last) / 1000))} 秒前</span>}
          </div>
        )}
        {wait?.stopAt && <div>若仍无响应，{Math.max(0, Math.ceil((wait.stopAt - now) / 1000))} 秒后请求停止</div>}
        {(retry || slow) && (
          <div className="agent-delay-actions">
            {retry && (
              <button type="button" onClick={inspect}>
                查看重试记录
              </button>
            )}
            <details>
              <summary>检查连接</summary>
              <p>
                {retry ? 'Codex 报告连接中断。' : '尚未收到连接错误通知。'}
                请检查本机网络、代理和模型服务。可使用输入框旁的停止按钮，Aria 不会自动重发消息。
              </p>
            </details>
          </div>
        )}
      </div>
    </div>
  )
}
export const working = (s: CodexSummary) => s.status === 'running' || s.status === 'starting' || s.status === 'stopping'
export function useAgentHistory(enabled: boolean) {
  const [warning, setWarning] = useState('')
  const [available, setAvailable] = useState<boolean | undefined>(enabled ? undefined : false)
  const [items, setItems] = useState<CodexSummary[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    let closed = false,
      seq = 0,
      timer: number
    const refresh = async () => {
      const n = ++seq
      clearTimeout(timer)
      try {
        const data = await api<{ available: boolean; compatibility?: { warning: string }; items: CodexSummary[] }>(
          'agent/list',
        )
        if (!closed && seq === n) {
          setItems(data.items)
          setAvailable(data.available)
          setWarning(data.compatibility?.warning ?? '')
          setError('')
          if (data.items.some(working)) timer = window.setTimeout(refresh, 3500)
        }
      } catch (e) {
        if (!closed && seq === n) setError(message(e))
      }
    }
    void refresh()
    window.addEventListener('codex-changed', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      closed = true
      clearTimeout(timer)
      window.removeEventListener('codex-changed', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [enabled])
  return { items, error, available, warning }
}
export function AgentButton({
  starred,
  s,
  current,
  select,
}: {
  starred: boolean
  s: CodexSummary
  current: string
  select: (id: string) => void
}) {
  return (
    <button
      aria-current={s.id === current ? 'page' : undefined}
      title={s.scratch ? s.title : s.path}
      onClick={() => select(s.id)}
    >
      {starred ? <Star className="history-star" /> : s.scratch ? <MessageCircle /> : <FolderOpen />}
      <span>{s.title}</span>
      {s.waiting ? <b>待确认</b> : working(s) ? <LoaderCircle className="spin" aria-label={statusLabel(s)} /> : null}
    </button>
  )
}

function Approval({
  request,
  busy,
  decide,
}: {
  request: CodexApproval
  busy: boolean
  decide: (accept: boolean, answers: string[]) => void
}) {
  const [answers, setAnswers] = useState(() => request.questions?.map(() => '') ?? [])
  const title = [request.agent, request.title].filter(Boolean).join(' · ')
  const step = request.extension
  const [label, decline] = step
    ? {
        install: ['确认安装', request.reason ? '暂不安装' : '不安装'],
        app: ['在浏览器连接', '暂不授权'],
        oauth: ['在浏览器授权', '暂不授权'],
        inspect: ['检测服务', '暂不检测'],
        check: ['检查连接', '结束引导'],
        waiting: ['', '取消授权请求'],
      }[step]
    : [request.questions ? '提交回答' : '允许本次', '拒绝']
  useEffect(() => {
    if (step !== 'check' || busy) return
    const refresh = () => decide(true, [])
    window.addEventListener('focus', refresh, { once: true })
    return () => window.removeEventListener('focus', refresh)
  }, [step, busy, decide])
  return (
    <div
      className="agent-approval"
      data-pending={pendingId.codex(request.key)}
      data-extension={step}
      role="group"
      aria-label={title}
    >
      <strong>{title}</strong>
      {request.reason && <p className="agent-setup-reason">{request.reason}</p>}
      {request.title.startsWith('MCP ·') && <p>提交的内容会发给此服务。请勿填写密码、密钥或验证码。</p>}
      {request.detail && <pre>{request.detail}</pre>}
      {request.questions?.map((q, i) => (
        <label key={i}>
          {q.label}
          {q.optional ? '（可选）' : ''}
          {q.choice ? (
            <select
              value={answers[i]}
              onChange={(e) => setAnswers(answers.map((v, j) => (i === j ? e.target.value : v)))}
            >
              <option value="">请选择</option>
              {q.options.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          ) : (
            <>
              <input
                list={request.key + '-' + i}
                value={answers[i]}
                maxLength={4000}
                onChange={(e) => setAnswers(answers.map((v, j) => (i === j ? e.target.value : v)))}
              />
              <datalist id={request.key + '-' + i}>
                {q.options.map((o) => (
                  <option key={o} value={o} />
                ))}
              </datalist>
            </>
          )}
        </label>
      ))}
      <div className="agent-actions">
        <button disabled={busy} onClick={() => decide(false, [])}>
          <X />
          {decline}
        </button>
        {step !== 'waiting' && (
          <button
            className="primary"
            disabled={busy || answers.some((a, i) => !request.questions?.[i]?.optional && !a.trim())}
            onClick={() => decide(true, answers)}
          >
            {step === 'app' || step === 'oauth' ? <ExternalLink /> : <Check />}
            {label}
          </button>
        )}
      </div>
    </div>
  )
}
function changed() {
  window.dispatchEvent(new Event('codex-changed'))
}
function useModelDefaults(
  profile: CodexProfile,
  fresh: boolean,
  snapshot: CodexSnapshot | undefined,
  panelOpen: boolean,
) {
  const [preview, setPreview] = useState<{ key: string; value: CodexModelDisplay }>()
  const settings = snapshot?.settings
  const inherited = !settings?.gateway && !(settings?.model && settings.effort)
  const needsDefaults = inherited && (snapshot ? !snapshot.canResume || !snapshot.model : fresh)
  // Creating an empty scratch draft for directory access doesn't change the defaults.
  const id = snapshot?.scratch && !settings?.model && !settings?.effort ? undefined : snapshot?.id
  const key = JSON.stringify([profile, id, id && snapshot?.path, settings?.model || '', settings?.effort || ''])
  useEffect(() => {
    if (!needsDefaults || panelOpen) return
    let disposed = false
    let reading = false
    const refresh = async () => {
      if (reading) return
      reading = true
      try {
        const value = await api<CodexModelDisplay>('agent/defaults', id ? { id } : { profile })
        if (!disposed) setPreview({ key, value })
      } catch {
        // A missing or older CLI should never prevent opening settings or sending.
        if (!disposed) setPreview(undefined)
      } finally {
        reading = false
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      disposed = true
      window.removeEventListener('focus', refresh)
    }
  }, [needsDefaults, key, id, profile, panelOpen])
  return needsDefaults && preview?.key === key ? preview.value : undefined
}

export function CodexAgent({
  directoryDraft,
  setAgentLinks,
  picker,
  initialSettings,
  checkDefault,
  controls,
  personal,
  openPersonal,
  plugins,
  id,
  navigation,
  manageDevices,
  select,
  profile,
  text,
  setText,
  busy,
  setBusy,
  warning,
  pendingFind,
  outerError,
  clearError,
}: {
  picker: PickerControl
  initialSettings: CodexSettings | undefined
  checkDefault: () => void
  id: string
  navigation: ReactNode
  controls: HistoryControls
  personal: Personal
  openPersonal: () => void
  directoryDraft: import('./DirectoryPicker').DraftControl | undefined
  plugins: FilePlugins
  manageDevices: () => void
  select: (id: string, created?: boolean) => void
  profile: CodexProfile
  text: string
  setText: (value: string) => void
  busy: boolean
  setBusy: (value: boolean) => void
  setAgentLinks: (links: CodexSummary['handoffs']) => void
  warning: string
  pendingFind: import('./chat/MessageFind').PendingFind | undefined
  outerError: string
  clearError: () => void
}) {
  const fresh = id === 'new'
  const [snapshot, setSnapshot] = useState<CodexSnapshot>()
  const [error, setError] = useState('')
  const [project, setProject] = useState<CodexProject>()
  const { transfer } = picker
  const { frozen, departed: transferred, incoming } = transfer
  const retired = !!snapshot?.settings?.gateway
  const readOnly = frozen || !picker.available || retired
  const running = snapshot && working(snapshot)
  const scratch = fresh || snapshot?.scratch
  const directoryVersion = snapshot?.fileScope?.state === 'selected' ? snapshot.fileScope.version : undefined
  const { refresh } = plugins
  const lastBlocked = snapshot?.entries.findLast(blockedPermission)?.id
  useEffect(() => {
    if (directoryVersion !== undefined) void refresh()
  }, [id, directoryVersion, lastBlocked, refresh])
  const [panel, setPanel] = useState<ResourceTab>()
  const [skills, setSkills] = useState<AgentSkill[]>([])
  const [showTrace, setShowTrace] = useState(false)
  const [selectedId, selectPending] = useState<string>()
  const pending = codexPending(snapshot)
  const index = Math.max(
    0,
    pending.findIndex((item) => item.id === selectedId),
  )
  const selected = pending[index]
  const trace = useTrace({
    pendingFind,
    pending,
    selectPending,
    engine: 'codex',
    id,
    snapshot,
    transfer,
    error: error || outerError,
    hasTabs: !fresh && !!snapshot,
    active: showTrace,
    setActive: setShowTrace,
  })
  const composer = useRef<HTMLTextAreaElement>(null)
  const modelPicker = useRef<{ open: () => void }>(null)
  const directoryPicker = useRef<{ open: () => void }>(null)
  const imagePicker = useRef<HTMLInputElement>(null)
  const [images, setImages] = useState<{ url: string; size: number }[]>([])
  const follow = useRef(true)
  const scroll = useRef<HTMLDivElement>(null)
  const [disconnected, connection] = useState<ConnectionIssue>()
  const retryPoll = useRef<() => void>(() => {})
  const revision = useRef(-1)
  const live = useRef(true)
  const draftId = useRef('')
  useEffect(
    () => () => {
      if (draftId.current) void api('agent/discard', { id: draftId.current }).catch(() => {})
    },
    [],
  )
  const apply = useCallback(
    (s: CodexSnapshot) => {
      if (!live.current || s.id !== (fresh ? draftId.current : id) || revision.current >= s.revision) return
      revision.current = s.revision
      setSnapshot(s)
      if (!fresh) setAgentLinks(s.handoffs)
    },
    [id, fresh, setAgentLinks],
  )
  useEffect(() => {
    live.current = true
    if (id === 'new')
      return () => {
        live.current = false
      }
    let timer: number,
      attempts = 0,
      reading = false,
      closed = false
    const poll = async () => {
      if (closed || reading) return
      clearTimeout(timer)
      reading = true
      let delay = 90
      try {
        const s = await api<CodexSnapshot | null>('agent/poll', { id, revision: revision.current })
        if (closed) return
        if (s) apply(s)
        attempts = 0
        connection(undefined)
      } catch (e) {
        if (closed) return
        if (terminalReadError(e)) {
          attempts = 0
          revision.current = -1
          setSnapshot(undefined)
          connection({ reason: message(e), stopped: true })
          return
        }
        connection({ reason: message(e) })
        delay = retryDelay(attempts++)
      } finally {
        reading = false
      }
      if (!closed) timer = window.setTimeout(poll, delay)
    }
    retryPoll.current = poll
    const online = () => {
      if (attempts) void poll()
    }
    window.addEventListener('online', online)
    void poll()
    return () => {
      window.removeEventListener('online', online)
      closed = true
      live.current = false
      clearTimeout(timer)
    }
  }, [id, apply])
  useEffect(() => {
    if (!fresh && snapshot) changed()
  }, [fresh, snapshot?.status, snapshot?.waiting, snapshot?.path, snapshot?.title, snapshot?.archived])
  useEffect(() => {
    const el = scroll.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [snapshot, transfer.timeline.segments])
  async function addImages(files: File[]) {
    if (!files.length || busy || running || readOnly) return
    setBusy(true)
    setError('')
    try {
      if (
        files.length + images.length > 4 ||
        [...files, ...images].reduce((n, f) => n + f.size, 0) > 10 * 1024 * 1024 ||
        files.some((f) => !['image/png', 'image/jpeg', 'image/webp'].includes(f.type))
      )
        throw Error()
      const next = await Promise.all(
        files.map(
          (f) =>
            new Promise<{ url: string; size: number }>((resolve, reject) => {
              const reader = new FileReader()
              reader.onerror = reject
              reader.onload = () => resolve({ url: String(reader.result), size: f.size })
              reader.readAsDataURL(f)
            }),
        ),
      )
      if (live.current) setImages([...images, ...next])
    } catch {
      setError('请选择 PNG、JPEG 或 WebP 图片，最多 4 张，共 10 MiB。')
    } finally {
      setBusy(false)
    }
  }
  const outgoing = () => ({
    ...personal.references,
    text,
    images: images.map((i) => i.url),
    skills: skills.map((s) => s.id),
    messageId: crypto.randomUUID(),
  })
  // Prepare a private scratch only when a user action needs it. Validate the
  // exact binding before granting a directory, connecting a project or sending.
  async function configure(current: CodexSnapshot, settings: CodexSettings) {
    return api<CodexSnapshot>('agent/configure', { id: current.id, revision: current.revision, settings })
  }
  async function prepareDraft(settings = initialSettings) {
    if (snapshot) return snapshot
    if (fresh) checkDefault()
    const draft = await api<CodexSnapshot>('agent/create', { profile, workspace: 'scratch' })
    try {
      const next = settings ? await configure(draft, settings) : draft
      if (!live.current) throw Error('会话已切换。')
      draftId.current = draft.id
      apply(next)
      return next
    } catch (e) {
      void api('agent/discard', { id: draft.id }).catch(() => {})
      throw e
    }
  }
  const [edit, setEdit] = useState<{ id: string; text: string }>()
  const retryMessage =
    snapshot?.status === 'failed' && !snapshot.failureUncertain && (snapshot.canEditRetry ?? snapshot.canRecover)
      ? snapshot.entries.find((e) => e.kind === 'user' && e.id === snapshot.runId)
      : undefined
  const editing = edit && retryMessage?.id === edit.id ? edit : undefined
  async function changeModel(settings: CodexSettings, recoverProfile?: CodexProfile) {
    setBusy(true)
    try {
      if (snapshot && recoverProfile) {
        const next = await api<CodexSnapshot>('agent/recover', {
          id: snapshot.id,
          revision: snapshot.revision,
          settings,
          profile: recoverProfile,
          confirm: true,
        })
        if (!live.current) return
        apply(next)
        // Retired gateways are read-only until recovery returns a fresh,
        // explicitly selected native binding. Re-open only a verified retry.
        const failed = next.entries.find((e) => e.kind === 'user' && e.id === next.runId)
        if (!text && !editing && failed && next.status === 'failed' && (next.canEditRetry ?? next.canRecover))
          setEdit({ id: failed.id, text: failed.text })
        setError('')
        clearError()
      } else if (snapshot) apply(await configure(snapshot, settings))
      else await prepareDraft(settings)
    } finally {
      setBusy(false)
    }
  }
  async function prepare(action: 'send' | 'attach' | ResourceTab) {
    if (busy) return
    setBusy(true)
    setError('')
    clearError()
    try {
      if (action === 'attach' && !snapshot && !initialSettings && !directoryDraft?.value) {
        const linked = await api<CodexSummary>('agent/create', {
          profile,
          grant: project?.grant,
          confirm: true,
        })
        if (live.current) {
          setProject(undefined)
          select(linked.id, true)
        }
        changed()
        return
      }
      let current = await prepareDraft()
      if (action !== 'attach' && action !== 'send') {
        setPanel(action)
        return
      }
      if (directoryDraft?.value) {
        current = await api<CodexSnapshot>('agent/directory', {
          id: current.id,
          revision: current.revision,
          change: directoryDraft.value.change,
        })
        if (!live.current) return
        apply(current)
        directoryDraft.set(undefined)
      }
      const result = await api<CodexSnapshot>('agent/' + action, {
        id: current.id,
        revision: current.revision,
        ...(action === 'attach' ? { grant: project?.grant, confirm: true } : outgoing()),
      })
      if (live.current) {
        apply(result)
        draftId.current = ''
        setSkills([])
        if (action === 'attach') setProject(undefined)
        else {
          modelPreferences().recent(codexChoice(result.profile ?? profile, result.settings))
          personal.reset()
          setText('')
          setImages([])
        }
        if (fresh) select(result.id, true)
      }
      changed()
    } catch (e) {
      personal.changed(e)
      if (live.current) setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function refreshScope() {
    if (!snapshot) return
    try {
      // Bypass long polling when the Mac inventory already lost a selected root.
      const next = await api<CodexSnapshot | null>('agent/poll', { id: snapshot.id, revision: -1 })
      if (next) apply(next)
    } catch (e) {
      if (live.current) setError(message(e))
    }
  }
  async function selectDirectory(change: FileScopeChange) {
    if (busy) return
    setBusy(true)
    try {
      const current = await prepareDraft()
      apply(await api<CodexSnapshot>('agent/directory', { id: current.id, revision: current.revision, change }))
    } finally {
      setBusy(false)
    }
  }
  async function revokeRetiredDirectory() {
    if (busy || !retired || !snapshot || directoryVersion === undefined) return
    setBusy(true)
    setError('')
    try {
      const { revision } = await api<DeviceStatus>('devices')
      if (!live.current) return
      const change: FileScopeChange = { directory: null, confirm: true, revision, version: directoryVersion }
      apply(await api<CodexSnapshot>('agent/directory', { id, revision: snapshot.revision, change }))
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function deviceAction(action: PermissionAction | WriteAction) {
    const result = await api<CodexSnapshot>('agent/' + ('requestId' in action ? 'permission' : 'calendar'), {
      id,
      action,
    })
    apply(result)
    if (action.choice === 'edit') composer.current?.focus()
  }
  async function chooseProject() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const g = await api<CodexProject | null>('agent/project', {})
      if (g && live.current) setProject(g)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  function resources(tab: ResourceTab) {
    if (fresh) void prepare(tab)
    else setPanel(tab)
  }
  async function act(action: string, body: object, regenerate = false) {
    if (busy || !snapshot) return
    setBusy(true)
    setError('')
    try {
      if (action === 'fork') {
        const fork = await api<CodexSummary>('agent/fork', {
          id,
          revision: snapshot.revision,
        })
        if (live.current) select(fork.id)
        changed()
        return
      }
      const result = await api<CodexSnapshot | null>('agent/' + action, {
        id,
        revision: snapshot.revision,
        ...body,
      })
      if (!live.current) return
      if (action === 'send' || action === 'steer') {
        const retry = 'retryOf' in body
        if (retry) setEdit(undefined)
        else if (!regenerate) setText('')
        if (action === 'send' && !retry && !regenerate) {
          modelPreferences().recent(codexChoice(snapshot.profile ?? profile, snapshot.settings))
          personal.reset()
          setSkills([])
          setImages([])
        }
        follow.current = true
      }
      if (result) apply(result)
    } catch (e) {
      personal.changed(e)
      if (incoming?.awaitingMessage) changed()
      setError(
        incoming?.awaitingMessage && e instanceof ApiError && e.code === 'STALE_REVISION'
          ? '交接接收方已变化。请打开模型选择器，重新确认接收方。'
          : message(e),
      )
    } finally {
      setBusy(false)
    }
  }
  const usage = snapshot?.usage
  const canSteer = !readOnly && (snapshot?.canSteer ?? (snapshot?.status === 'running' && !snapshot.waiting))
  const send = () => {
    if (!text.trim() || busy || project || readOnly || editing) return
    if (fresh) void prepare('send')
    else if (snapshot) {
      if (!running) void act('send', outgoing())
      else if (canSteer) void act('steer', { text, messageId: crypto.randomUUID(), runId: snapshot.runId })
    }
  }
  function retry() {
    if (!editing?.text.trim() || locked) return
    void act('send', { text: editing.text, retryOf: editing.id, messageId: crypto.randomUUID() })
  }
  const blank = (fresh || !!snapshot) && !incoming && !snapshot?.entries.length
  const settings = snapshot ? snapshot.settings : initialSettings
  const gateway = settings?.gateway
  const source = gateway ? '原 Codex 网关 · ' + gateway.name : codexName(snapshot?.profile ?? profile)
  const defaults = useModelDefaults(
    snapshot?.profile ?? profile,
    fresh && !initialSettings,
    snapshot,
    !!panel || readOnly,
  )
  const model = defaults?.model || snapshot?.model || settings?.model
  const preset = defaults?.effortPreset ?? (snapshot?.effortPreset || settings?.effort || gateway?.effort)
  const level = (defaults ?? snapshot)?.effectiveEffort || codexRequestEffort(preset)
  const hint = effortHint(preset, level)
  const effort = preset || (level !== 'disabled' && level)
  const modelLabel = [source, model, effort].filter(Boolean).join(' · ')
  const pickerDisabled =
    busy ||
    !!project ||
    (!fresh && !snapshot) ||
    !!snapshot?.waiting ||
    !!snapshot?.approvals.length ||
    !!snapshot?.calendar ||
    !!snapshot?.devicePermission ||
    transfer.pickerLocked
  const locked = (!fresh && !snapshot) || busy || !!running || !!project || readOnly
  const entries = snapshot?.entries.filter(inChat) ?? []
  const messages = entries.map((e, seq) =>
    e.kind === 'user' || e.kind === 'answer'
      ? { seq, role: e.kind === 'user' ? ('user' as const) : ('assistant' as const), content: e.text }
      : undefined,
  )
  const history = messages.filter((m) => m !== undefined)
  const disabled =
    locked || pickerDisabled || !!editing || !!snapshot?.failureUncertain || snapshot?.status === 'failed'
  const canFork = snapshot?.canResume && !text.trim() && !images.length && !skills.length
  const actions = useMessageActions(
    history,
    text,
    (value) => {
      setText(value)
      composer.current?.focus()
    },
    (value) => act('send', { text: value, messageId: crypto.randomUUID(), images: [], skills: [] }, true),
    disabled,
    {
      available: !!canFork,
      label: scratch
        ? '将从当前完整线程创建分支，使用新的临时工作区。'
        : '将从当前完整线程创建分支，与原对话共用项目文件。',
      fork: () => {
        if (canFork) void act('fork', {})
      },
    },
  )
  return (
    <>
      {actions.dialog}
      <section className={'room agent-room' + (blank && !project ? ' chat-start' : '')}>
        <header>
          {navigation}
          {!fresh && snapshot && (
            <>
              <span className="title" title={snapshot.title}>
                {snapshot.title}
              </span>
              {trace.tabs}
              <QuickMenu className="agent-details" label="对话详情" below trigger={<Ellipsis />}>
                {trace.findButton}
                <div className="menu-info">
                  {statusLabel(snapshot)}
                  <small>{modelLabel}</small>
                  {hint && <small>{hint}</small>}
                  {usage && (
                    <small>
                      对话累计 {usage.total.toLocaleString()} tokens
                      <br />
                      输入 {usage.input}（缓存 {usage.cached}）<br />
                      输出 {usage.output}（推理 {usage.reasoning}）
                    </small>
                  )}
                  {!!snapshot.decisionTokens && (
                    <small>旧版预判用量 {snapshot.decisionTokens.toLocaleString()} tokens</small>
                  )}
                </div>
                <div className="menu-info">
                  {scratch ? '工作区路径' : '项目路径'}
                  <small>{snapshot.path}</small>
                </div>
                <hr />
                {!scratch && !retired && (
                  <button className="agent-review" disabled={locked} onClick={() => void act('review', {})}>
                    <ScanSearch />
                    审查未提交的更改
                  </button>
                )}
                {snapshot.canResume && !retired && (
                  <>
                    <button
                      className="agent-fork"
                      disabled={locked || !!text.trim() || !!images.length || !!skills.length}
                      onClick={() => void act('fork', {})}
                    >
                      <GitFork />
                      <span>
                        创建对话分支<small>{scratch ? '新建临时工作区' : '共用项目文件'}</small>
                      </span>
                    </button>
                    <button className="agent-compact" disabled={locked} onClick={() => void act('compact', {})}>
                      <Shrink />
                      压缩上下文
                    </button>
                  </>
                )}
                <hr />
                <HistoryActions
                  item={{ ...snapshot, handoffs: transfer.links }}
                  disabled={!!running || busy}
                  controls={controls}
                />
              </QuickMenu>
            </>
          )}
        </header>
        {trace.panel}
        <div {...trace.chatProps}>
          {trace.findBar}
          {trace.notice}
          {project && (
            <div className="agent-scope">
              <strong>关联可信项目</strong>
              <p>{project.path}</p>
              <p>
                本对话将固定到这个项目。Codex 可运行工具、修改项目文件，也可能读取项目外的文件。部分操作需要你确认。
                受信任的 Hooks
                可自动运行命令，插件和应用可能访问外部服务。项目指令、配置、对话历史和文件内容可能发送至配置的服务。
              </p>
              <div className="agent-actions">
                <button disabled={busy} onClick={() => setProject(undefined)}>
                  取消
                </button>
                <button className="primary" disabled={busy} onClick={() => void prepare('attach')}>
                  确认关联
                </button>
              </div>
            </div>
          )}
          {snapshot && panel && (
            <ResourcePanel
              initial={panel}
              snapshot={snapshot}
              selected={skills}
              close={() => setPanel(undefined)}
              save={(s, picked) => {
                apply(s)
                setSkills(picked)
                setPanel(undefined)
              }}
            />
          )}
          <div
            ref={scroll}
            className={'dialog' + (blank ? ' blank' : '')}
            onScroll={(e) => {
              const el = e.currentTarget
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70
            }}
          >
            {fresh || snapshot ? (
              <article>
                <HandoffHistory transfer={transfer} summary={trace.summary} />
                {snapshot?.truncated && <p className="agent-notice">这里只保留最近的记录，完整线程由 Codex 管理。</p>}
                {blank && !project && !retired && (
                  <Welcome project={!scratch}>
                    <PendingItems personal={personal} open={openPersonal} />
                    <ScenarioPrompts
                      draft={text}
                      fill={(value) => {
                        setText(value)
                        composer.current?.focus()
                      }}
                      disabled={busy}
                      available={{
                        files: snapshot?.deviceTools !== false,
                        calendar: snapshot?.deviceTools !== false,
                        memory: personal.enabled,
                      }}
                      openDirectory={() => directoryPicker.current?.open()}
                      directorySelected={(directoryDraft?.value?.scope ?? snapshot?.fileScope)?.state === 'selected'}
                    />
                  </Welcome>
                )}
                {snapshot &&
                  entries.map((e, i) => (
                    <HistoryRow
                      findId={e.id}
                      key={e.id}
                      defer={i < entries.length - 24 && e.id !== snapshot.runId && editing?.id !== e.id}
                      turn={e.kind === 'user' ? e.id : undefined}
                    >
                      {() => (
                        <>
                          {editing?.id === e.id ? (
                            <div className="user" data-find={e.id} data-turn={e.id}>
                              <div className="agent-edit">
                                <textarea
                                  autoFocus
                                  aria-label="编辑失败消息"
                                  maxLength={32000}
                                  rows={Math.min(10, Math.max(2, editing.text.split('\n').length))}
                                  value={editing.text}
                                  readOnly={locked}
                                  onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
                                  onChange={(event) => setEdit({ id: e.id, text: event.target.value })}
                                  onKeyDown={(event) => {
                                    if (composing(event.nativeEvent) || busy) return
                                    if (event.key === 'Escape') setEdit(undefined)
                                    if (event.key === 'Enter' && !event.shiftKey) {
                                      event.preventDefault()
                                      retry()
                                    }
                                  }}
                                />
                                <div>
                                  {e.title && <small>仅重试文字，不附带图片、技能或记忆。</small>}
                                  <button disabled={busy} onClick={() => setEdit(undefined)}>
                                    取消
                                  </button>
                                  <button className="primary" disabled={locked || !editing.text.trim()} onClick={retry}>
                                    重试发送
                                  </button>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <Entry
                              entry={e}
                              actions={
                                messages[i] && (
                                  <MessageActions
                                    message={messages[i]}
                                    branch={!!canFork && messages[i] === history.at(-1)}
                                    act={disabled ? undefined : (action) => actions.start(messages[i]!, action)}
                                  />
                                )
                              }
                              remember={
                                personal.enabled
                                  ? () =>
                                      personal.capture(e.text, {
                                        engine: 'codex',
                                        conversation: snapshot.id,
                                        message: e.id,
                                        title: snapshot.title,
                                      })
                                  : undefined
                              }
                            />
                          )}
                          {snapshot.status === 'failed' && e.kind === 'user' && e.id === snapshot.runId && !editing && (
                            <div className="agent-retry" role="group" aria-label="本轮恢复">
                              <span role="status">
                                {trace.networkStatus && trace.networkRetries
                                  ? '网络重试：' + trace.networkStatus + '。'
                                  : null}
                                {snapshot.failureUncertain
                                  ? '执行结果未确认，请先核对操作记录，避免重复执行。'
                                  : retryMessage && !readOnly
                                    ? pickerDisabled
                                      ? '本轮未完成。编辑后需手动发送。'
                                      : '本轮未完成。编辑或切换模型后，需手动发送。'
                                    : '本轮未完成，请先核对操作记录。'}
                              </span>
                              {!!trace.networkRetries && (
                                <button type="button" onClick={trace.inspectNetwork}>
                                  查看重试记录 · {trace.networkRetries} 次
                                </button>
                              )}
                              {retryMessage && !readOnly && (
                                <>
                                  <button
                                    type="button"
                                    disabled={locked}
                                    onClick={() => setEdit({ id: e.id, text: e.text })}
                                  >
                                    编辑并重试
                                  </button>
                                  {!pickerDisabled && (
                                    <button type="button" onClick={() => modelPicker.current?.open()}>
                                      切换模型
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                          <MemoryReferences personal={personal} refs={e.personalRefs} />
                          {e.kind === 'user' && trace.summary(e.id)}
                        </>
                      )}
                    </HistoryRow>
                  ))}
                <ExecutionResults results={trace.results} />
                {running && (
                  <AgentProgress
                    activeNetworkRetries={trace.activeNetworkRetries}
                    snapshot={snapshot}
                    inspect={trace.inspectNetwork}
                    timing={trace.inspectTiming}
                  />
                )}
              </article>
            ) : (
              !error && <LoaderCircle className="spin loading" />
            )}
          </div>
          <div className="dock">
            {transfer.draft && <HandoffDialog transfer={transfer} source={snapshot?.title ?? '原对话'} />}
            <HandoffBanner
              reopen={pickerDisabled ? undefined : () => modelPicker.current?.open()}
              inspect={trace.inspectHandoff}
              transfer={transfer}
            />
            {retired && !transferred && !frozen && (
              <div className="handoff-banner" role="status">
                <span>原网关已停用</span>
                {directoryVersion !== undefined && (
                  <button disabled={pickerDisabled || !!running} onClick={() => void revokeRetiredDirectory()}>
                    解除目录授权
                  </button>
                )}
                <button disabled={pickerDisabled} onClick={() => modelPicker.current?.open()}>
                  选择模型继续
                </button>
              </div>
            )}
            {!picker.available && !warning && !transferred && !retired && (
              <p className="codex-compatibility">Codex 不可用，可查看历史或选择直连模型交接。</p>
            )}
            {warning && (
              <p className="codex-compatibility" role="alert">
                {warning}
              </p>
            )}
            <Feedback
              error={error || outerError}
              clear={() => {
                if (error) setError('')
                else clearError()
              }}
              disconnected={disconnected}
              retry={() => retryPoll.current()}
            />
            <div className="agent-approvals">
              {pending.length > 1 && (
                <div className="approval-nav" role="group" aria-label="切换待处理事项">
                  <span aria-live="polite">
                    待处理 {index + 1} / {pending.length}
                  </span>
                  <button disabled={!index} onClick={() => selectPending(pending[index - 1]?.id)}>
                    <ChevronLeft /> 上一项
                  </button>
                  <button disabled={index === pending.length - 1} onClick={() => selectPending(pending[index + 1]?.id)}>
                    下一项 <ChevronRight />
                  </button>
                </div>
              )}
              {snapshot?.devicePermission && (
                <div hidden={selected?.id !== pendingId.permission(snapshot.devicePermission)}>
                  <DeviceApproval
                    id={id}
                    card={snapshot.devicePermission}
                    key={snapshot.devicePermission.requestId}
                    onAction={deviceAction}
                  />
                </div>
              )}
              {snapshot?.calendar && (
                <div
                  hidden={
                    snapshot.calendar.phase !== 'dispatching' && selected?.id !== pendingId.calendar(snapshot.calendar)
                  }
                >
                  <CalendarCard
                    id={id}
                    card={snapshot.calendar}
                    key={snapshot.calendar.callId}
                    onAction={deviceAction}
                  />
                </div>
              )}
              {snapshot?.approvals.map((request) => {
                const visible = selected?.id === pendingId.codex(request.key)
                return (
                  <div key={request.key} hidden={!visible}>
                    <Approval
                      request={request}
                      busy={busy || !visible || showTrace}
                      decide={(accept, answers) => void act('decide', { key: request.key, accept, answers })}
                    />
                  </div>
                )
              })}
            </div>
            {!retired && directoryVersion !== undefined && plugins.panel && (
              <FilePluginNotice
                panel={plugins.panel}
                disabled={locked || !!snapshot?.waiting || !!snapshot?.calendar}
                enable={plugins.enable}
              />
            )}
            <div className="composer">
              {!running && !readOnly && <MemoryBadge personal={personal} disabled={busy} text={text} />}
              <input
                ref={imagePicker}
                hidden
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                onChange={(e) => {
                  void addImages(Array.from(e.currentTarget.files ?? []))
                  e.currentTarget.value = ''
                }}
              />
              {!!images.length && (
                <div className="agent-picked">
                  {images.map((img, i) => (
                    <button
                      key={i}
                      disabled={busy}
                      aria-label={'移除图片 ' + (i + 1)}
                      onClick={() => setImages(images.filter((_, j) => i !== j))}
                    >
                      <img src={img.url} alt={'图片 ' + (i + 1)} />
                      <X />
                    </button>
                  ))}
                </div>
              )}
              {!!skills.length && (
                <div className="agent-picked">
                  {skills.map((s) => (
                    <button
                      key={s.id}
                      disabled={busy}
                      onClick={() => setSkills(skills.filter((x) => x.id !== s.id))}
                      aria-label={'移除技能 ' + s.name}
                    >
                      <span>${s.name}</span>
                      <X />
                    </button>
                  ))}
                </div>
              )}
              <textarea
                ref={composer}
                autoFocus
                aria-label="发送消息"
                maxLength={32000}
                value={text}
                rows={2}
                readOnly={busy || frozen}
                placeholder={
                  canSteer ? '补充当前任务的要求，回车发送' : running ? '可以先写下一个任务…' : '给 Aria 发消息…'
                }
                onChange={(e) => setText(e.target.value)}
                onPaste={(e) => {
                  const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'))
                  if (!files.length || running) return guardPaste(e, setError)
                  e.preventDefault()
                  void addImages(files)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !composing(e.nativeEvent)) {
                    e.preventDefault()
                    send()
                  }
                }}
              />
              <div className="controls">
                <QuickMenu className="agent-tools" label="对话工具" trigger={<Plus />} disabled={locked}>
                  {scratch && !incoming?.awaitingMessage && (
                    <button className="agent-folder" onClick={() => void chooseProject()}>
                      <FolderOpen />
                      关联项目
                    </button>
                  )}
                  <button
                    className="agent-images"
                    disabled={images.length >= 4}
                    onClick={() => imagePicker.current?.click()}
                  >
                    <ImagePlus />
                    添加图片
                  </button>
                  <button className="agent-skills" onClick={() => resources('技能')}>
                    <Puzzle />
                    选择技能
                  </button>
                </QuickMenu>
                <ModelPicker
                  ref={modelPicker}
                  control={picker}
                  codex={{
                    profile: snapshot?.profile ?? profile,
                    snapshot,
                    settings,
                    title: [modelLabel, hint].filter(Boolean).join('\n'),
                    account: () => resources('账号'),
                    change: changeModel,
                    hasAttachments: !!images.length || !!skills.length,
                  }}
                  fallback={[model || '跟随 Codex', effort].filter(Boolean).join(' · ')}
                  disabled={pickerDisabled}
                  active={!!running}
                />
                {retired ? null : snapshot?.deviceTools === false ? (
                  <button className="directory-trigger" disabled title="新建 Codex 对话后可授权目录">
                    <FolderCheck />
                    <span>目录不可用</span>
                  </button>
                ) : (
                  <DirectoryPicker
                    ref={directoryPicker}
                    refreshScope={refreshScope}
                    plugins={plugins}
                    draft={snapshot?.fileScope ? undefined : directoryDraft}
                    current={snapshot?.fileScope}
                    defaultAllowed={false}
                    active={!!running || !!snapshot?.calendar}
                    disabled={locked || !!incoming?.awaitingMessage}
                    manage={manageDevices}
                    select={selectDirectory}
                    stop={undefined}
                    codexDestination={[source, model].filter(Boolean).join(' · ')}
                  />
                )}
                {!running && <span className="key-hint">Shift + Enter 换行</span>}
                {canSteer && text.trim() && (
                  <button className="agent-steer" disabled={busy} onClick={send}>
                    {snapshot?.calendar?.phase === 'prepared' ? '修改要求' : '补充要求'}
                  </button>
                )}
                {running ? (
                  <button
                    className="stop"
                    disabled={busy || snapshot.status === 'stopping'}
                    onClick={() => void act('stop', { runId: snapshot.runId })}
                  >
                    <Square />
                    停止
                  </button>
                ) : (
                  <button
                    className="send"
                    aria-label="发送给 Codex"
                    disabled={locked || !!editing || !text.trim()}
                    onClick={send}
                  >
                    <ArrowUp />
                  </button>
                )}
              </div>
            </div>
            <div className="note" title={snapshot?.path} aria-live="polite" aria-atomic="true">
              <span>
                <Terminal />
                {source}
              </span>
              {!scratch && snapshot && (
                <span className="agent-project" title={snapshot.path}>
                  <FolderOpen />
                  <span>{snapshot.path.split('/').pop()}</span>
                </span>
              )}
              <span>
                <ShieldCheck />
                {retired
                  ? '仅可查看历史'
                  : snapshot?.settings?.permissions === 'read-only'
                    ? '只读沙箱'
                    : '可写入' +
                      (scratch ? '临时工作区' : '项目') +
                      (snapshot?.settings?.permissions === 'on-request' ? ' · 按需审批' : '')}
              </span>
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
