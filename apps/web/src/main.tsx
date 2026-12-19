import { EffortSelect } from './EffortSelect'
import type { ReasoningEffort } from '@aria/contracts'
import { countExtension } from '@aria/contracts/file-count'
import { CodexAgent, useAgentHistory, AgentRow } from './CodexAgent'
import { SkillSuggestions } from './CodexSkills'
import { Migration } from './Migration'
import { localCore, initializeWorkspace, remote, damagedWorkspace } from './api'
import { WorkspaceSettings } from './WorkspaceSettings'
import { conversationEvents } from './conversation-events'
import { CalendarCard } from './CalendarCard'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Server,
  Clock3,
  Bookmark,
  Puzzle,
  Settings2,
  Settings as SettingsIcon,
  ChevronsUpDown,
  FoldVertical,
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  CircleHelp,
  KeyRound,
  LoaderCircle,
  LogOut,
  Mail,
  Menu,
  MessageCircle,
  PanelLeft,
  Plus,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { MemoryBadge, MemoryOverlays, PendingItems, useMemoryPlugin } from './plugins/memory'
import { Answer } from './Answer'
import { Welcome } from './Welcome'
import { QuickMenu } from './QuickMenu'
import type {
  AnswerPreview,
  ConversationModel,
  ConversationModelChange,
  FileScopeChange,
  PluginChange,
  PluginPanel,
  ConversationItem,
  ChatSnapshot,
  SessionInfo,
  ModelAttempt,
} from '@aria/contracts'
import { DeleteConversation } from './DeleteConversation'
import { Approval, FileRecovery, FilePicker } from './Devices'
import { displayModel, findLocal, isLocal, localListener, localProblem } from './local-model'
import { DirectoryPicker, FilePluginNotice } from './DirectoryPicker'
import { ModelPicker } from './ModelPicker'
import { serverBinding, useNewChatModel } from './new-chat-model'
import { api, sendMessage, assistant, scoped, ApiError, login, message, session } from './api'
const Settings = lazy(() => import('./Settings').then(({ Settings }) => ({ default: Settings })))
import { currentPage, pushPage, returnToChat, type SpacePage } from './space'
import { ActivityTrigger } from './ActivityPanel'
import { ConversationActivity } from './ConversationActivity'
import { Timeline } from './Progress'
import { desktop, DeviceWindow } from './Desktop'
import './style.css'
import './settings.css'
import './conversation.css'

function Brand() {
  return (
    <div className="brand">
      <img src="/aria.svg" alt="" />
      Aria
    </div>
  )
}
function SignIn({ info, enter }: { info: SessionInfo; enter: (value: SessionInfo) => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <main className="signin">
      <section className="landscape" aria-hidden="true">
        <Brand />
        <div className="sun" />
        <div className="mountains" />
      </section>
      <section className="login">
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              enter(await login(info.registered, code.trim()))
            } catch (err) {
              setError(message(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <Brand />
          <h1>{info.registered ? '欢迎回来' : '你好，我是 Aria'}</h1>
          <p>
            {info.registered
              ? '使用通行密钥，继续上次的对话。'
              : '首次使用，请输入启动终端中 ARIA_SETUP 后的绑定码，再用本机指纹、面容或 PIN 创建通行密钥。'}
          </p>
          {!info.registered && (
            <label>
              初始绑定码
              <input
                autoFocus
                required
                autoComplete="off"
                type="password"
                placeholder="输入一次性绑定码"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
          )}
          <button className="primary" disabled={busy}>
            {busy ? <LoaderCircle className="spin" /> : <KeyRound />}
            {info.registered ? '使用通行密钥登录' : '创建通行密钥'}
          </button>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="footnote">
            {info.profile === 'demo' ? '本地演示' : info.model ? '对话模型 · ' + info.model : '未配置模型'}
            ，登录后可查看模型入口和工具设置。
          </div>
        </form>
      </section>
    </main>
  )
}
const prompts = [
  { icon: Clock3, title: '世界时钟', text: '伦敦现在几点？' },
  { icon: Mail, title: '润色邮件', text: '帮我润色邮件' },
  { icon: CircleHelp, title: '了解一个知识点', text: '为什么天空是蓝色的？' },
]
type ChatSource = 'local' | 'aria' | 'direct'
const sourceKey = 'aria.chat.source.' + assistant
function preferredSource(): ChatSource {
  try {
    const source = localStorage.getItem(sourceKey)
    if (source === 'aria' || source === 'direct') return source
  } catch {}
  return 'local'
}
function agentFromUrl() {
  if (!localCore || remote || damagedWorkspace) return ''
  const id = new URLSearchParams(location.search).get('agent') ?? ''
  return id === 'new' || /^[a-f0-9-]{36}$/.test(id) ? id : ''
}
function fromUrl() {
  if (agentFromUrl()) return ''
  return new URLSearchParams(location.search).get('chat') ?? ''
}

function Chat({
  info,
  leave,
  onSession,
}: {
  info: SessionInfo
  leave: () => void
  onSession: (s: SessionInfo) => void
}) {
  const [panel, setPanel] = useState<PluginPanel>()
  const updatePanel = useCallback((next: PluginPanel) => {
    setPanel((current) => (current && current.revision > next.revision ? current : next))
  }, [])
  const [preview, setPreview] = useState<(AnswerPreview & { id: string }) | null>(null)
  const follow = useRef(true)
  const [page, setPage] = useState<SpacePage | null>(() => (damagedWorkspace ? 'workspace' : currentPage()))
  const [deleting, setDeleting] = useState<ConversationItem | null>(null)
  const changes = useRef<BroadcastChannel | null>(null)
  const listVersion = useRef(0)
  const [items, setItems] = useState<ConversationItem[]>([])
  const [id, setId] = useState(fromUrl)
  const [agentId, setAgentId] = useState(agentFromUrl)
  const onMac = localCore && !remote && !damagedWorkspace
  const agents = useAgentHistory(onMac)
  const personal = useMemoryPlugin(onMac, panel, info.settings)
  const resetPersonal = personal.reset
  const [source, setSource] = useState(preferredSource)
  const [agentKey, resetAgent] = useState(0)
  const empty = !id && (!agentId || agentId === 'new')
  const codex = !!agentId || (empty && agents.available === true && source !== 'direct')
  function chooseSource(next: ChatSource) {
    resetAgent((v) => v + 1)
    setSource(next)
    setError('')
    if (agentId === 'new') {
      history.replaceState(null, '', scoped(location.pathname))
      setAgentId('')
    }
    try {
      localStorage.setItem(sourceKey, next)
    } catch {}
  }
  const [showActivity, setShowActivity] = useState(false)
  const selectAgent = useCallback(
    (key: string, created = false) => {
      history.pushState(null, '', scoped(key ? '?agent=' + encodeURIComponent(key) : location.pathname))
      setPage(null)
      setId('')
      if (!created) {
        resetPersonal()
        resetAgent((v) => v + 1)
        setText('')
      }
      setError('')
      setAgentId(key)
      setShowActivity(false)
      setDeleting(null)
      if (innerWidth <= 760) setSide(false)
    },
    [resetPersonal],
  )
  const [loaded, setLoaded] = useState<{ id: string; snapshot: ChatSnapshot; requests: ModelAttempt[] }>()
  // 切换会话的首帧也必须匹配，不能等到 effect 清理后才隐藏旧数据。
  const current = loaded?.id === id ? loaded : undefined
  const snapshot = current?.snapshot
  const [modelRefresh, refreshModel] = useState(0)
  const preference = useNewChatModel(!id && !codex, info.modelRouteId, modelRefresh)
  const conversationModel = snapshot?.conversationModel ?? preference.preview
  const modelRouteId = conversationModel?.modelRouteId ?? info.modelRouteId
  const [overrides, setOverrides] = useState(new Map<string, ReasoningEffort>())
  const effortKey = (conversation: string) =>
    JSON.stringify([
      conversation,
      conversationModel?.id ?? null,
      conversationModel?.model ?? info.model,
      conversationModel?.profile ?? info.profile,
    ])
  const effort = overrides.get(effortKey(id))
  function setTemporary(value: ReasoningEffort | undefined, target = id) {
    const key = effortKey(target)
    setOverrides((current) => {
      const next = new Map(current)
      if (!id && target) next.delete(effortKey(''))
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    })
  }
  const directoryPicker = useRef<{ open: () => void }>(null)
  const [requestedModel, requestModel] = useState<{ id: string | undefined } | null>(null)
  const localTurns = useRef(new Map<string, ReturnType<typeof localListener>>())
  const background = useRef(new Map<string, () => void>())
  useEffect(
    () => () => {
      for (const turn of localTurns.current.values()) turn.stop()
      localTurns.current.clear()
      for (const close of background.current.values()) close()
    },
    [],
  )
  const updateModels = useCallback(
    (next: SessionInfo) => {
      onSession(next)
      refreshModel((version) => version + 1)
    },
    [onSession],
  )
  const requests = current?.requests ?? []
  const title = items.find((i) => i.conversationId === id)?.title ?? (id ? '当前对话' : '新对话')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [side, setSide] = useState(() => innerWidth > 760)
  useEffect(() => {
    const narrow = matchMedia('(max-width: 760px)')
    const onResize = () => {
      if (narrow.matches) setSide(false)
    }
    narrow.addEventListener('change', onResize)
    return () => narrow.removeEventListener('change', onResize)
  }, [])
  const bottom = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const retry = useRef<{ conversation: string; clientMessageId: string; text: string } | null>(null)
  const refreshList = useCallback(async () => {
    const version = ++listVersion.current
    try {
      const items = await api<ConversationItem[]>('conversations')
      if (version === listVersion.current) setItems(items)
    } catch (e) {
      if (version === listVersion.current) setError(message(e))
    }
  }, [])
  const refreshPlugins = useCallback(
    () =>
      api<PluginPanel>('plugins')
        .then(updatePanel)
        .catch((e) => setError(message(e))),
    [updatePanel],
  )
  const directoryVersion = snapshot?.fileScope?.state === 'selected' ? snapshot.fileScope.version : undefined
  useEffect(() => {
    // A saved directory grant can outlive the assistant's plugin settings.
    if (directoryVersion !== undefined && !remote) void refreshPlugins()
  }, [id, directoryVersion, refreshPlugins])
  useEffect(() => {
    void refreshList()
    // Separate browser and WKWebView processes cannot share a BroadcastChannel.
    const onFocus = () => {
      void refreshList()
      void refreshPlugins()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshList, refreshPlugins])
  const select = useCallback(
    (next: string, push = true, keepSelection = false) => {
      if (!keepSelection) resetPersonal()
      if (push) {
        history.pushState(null, '', scoped(next ? '?chat=' + encodeURIComponent(next) : location.pathname))
        setPage(null)
      }
      if (next !== fromUrl() && !push) return
      setAgentId(agentFromUrl())
      resetAgent((v) => v + 1)
      setId((prev) => (prev === next ? prev : next))
      setError('')
      setText('')
      if (innerWidth <= 760) setSide(false)
      field.current?.focus()
    },
    [resetPersonal],
  )
  useEffect(() => {
    const listener = () => {
      setPage(currentPage())
      if (fromUrl() !== id || agentFromUrl() !== agentId) select(fromUrl(), false)
    }
    window.addEventListener('popstate', listener)
    return () => window.removeEventListener('popstate', listener)
  }, [select, id, agentId])
  const sidebarButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const openPage = useCallback((next: SpacePage) => {
    if (!currentPage() && document.activeElement instanceof HTMLElement) returnFocus.current = document.activeElement
    if (remote && next !== 'plugins') next = 'workspace'
    pushPage(next)
    setPage(next)
    if (innerWidth <= 760) setSide(false)
  }, [])
  useEffect(() => {
    if (!desktop) return
    const models = () => openPage('models')
    const workspace = () => openPage('workspace')
    window.addEventListener('aria-open-workspace', workspace)
    window.addEventListener('aria-open-models', models)
    document.documentElement.dataset.management = 'ready'
    return () => {
      window.removeEventListener('aria-open-workspace', workspace)
      window.removeEventListener('aria-open-models', models)
    }
  }, [openPage])
  const back = useCallback(() => {
    returnToChat()
    setPage(currentPage())
  }, [])
  useEffect(() => {
    if (!desktop) return
    const returnChat = () => {
      if (currentPage() === 'models' || currentPage() === 'workspace') back()
    }
    window.addEventListener('aria-return-chat', returnChat)
    return () => window.removeEventListener('aria-return-chat', returnChat)
  }, [back])
  useEffect(() => {
    if (page) {
      setShowActivity(false)
      setDeleting(null)
    } else if (returnFocus.current) {
      const target = returnFocus.current
      returnFocus.current = null
      if (target.isConnected && target !== document.body) target.focus({ preventScroll: true })
      else (sidebarButton.current ?? field.current)?.focus({ preventScroll: true })
    }
  }, [page])
  const forget = useCallback(
    (removedId: string) => {
      localTurns.current.get(removedId)?.stop()
      localTurns.current.delete(removedId)
      background.current.get(removedId)?.()
      listVersion.current++
      setItems((prev) => prev.filter((item) => item.conversationId !== removedId))
      setDeleting((prev) => (prev?.conversationId === removedId ? null : prev))
      if (retry.current?.conversation === removedId) retry.current = null
      if (fromUrl() === removedId) {
        const url = new URL(location.href)
        url.searchParams.delete('chat')
        history.replaceState(history.state, '', url)
        setShowActivity(false)
        setLoaded(undefined)
        select('', false)
      }
      void refreshList()
    },
    [select, refreshList],
  )
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('aria-deleted')
    changes.current = channel
    channel.onmessage = (e) => {
      if (typeof e.data === 'string' && e.data) forget(e.data)
    }
    return () => {
      changes.current = null
      channel.close()
    }
  }, [forget])
  useEffect(() => {
    setLoaded(undefined)
    setPreview(null)
    follow.current = true
    setOffline(false)
    if (!id) return
    background.current.get(id)?.()
    const url = 'conversations/' + encodeURIComponent(id)
    let disposed = false,
      stream: ReturnType<typeof conversationEvents> | undefined,
      reading = false,
      again = false
    let timer: number | undefined
    let last = 0
    let keepAlive: (() => void) | undefined
    // Reconnecting an event stream must not silently retarget an unsent draft.
    let displayed: ChatSnapshot['conversationModel']
    let displayedFiles: ChatSnapshot['fileScope'] | null
    async function refresh() {
      if (disposed) return
      if (reading) {
        again = true
        return
      }
      reading = true
      try {
        const [snap, calls] = await Promise.all([api<ChatSnapshot>(url), api<ModelAttempt[]>(url + '/requests')])
        if (disposed) return
        if (!displayed && snap.conversationModel)
          displayed = remote ? snap.conversationModel : await displayModel(snap.conversationModel)
        if (disposed) return
        if (displayedFiles === undefined) displayedFiles = snap.fileScope ?? null
        if ((snap.fileScope?.version ?? 0) !== (displayedFiles?.version ?? 0)) {
          setError('读取目录已变更，请重新打开会话核对。')
          if (displayedFiles) snap.fileScope = displayedFiles
          else delete snap.fileScope
        }
        setLoaded({ id, snapshot: displayed ? { ...snap, conversationModel: displayed } : snap, requests: calls })
        setOffline(false)
        last = snap.lastEventSeq
        if (!stream) {
          stream = conversationEvents(url, last)
          // Only the tab that initiated a local turn may spend its local credentials.
          stream.addEventListener('model.local', (event) => {
            keepAlive?.()
            localTurns.current.get(id)?.receive(event)
          })
          stream.onmessage = (e) => {
            const turn = localTurns.current.get(id)
            if (turn?.finished(JSON.parse(e.data).type)) {
              localTurns.current.delete(id)
              if (disposed) background.current.get(id)?.()
            }
            if (Number(e.lastEventId) > last) void refresh()
          }
          stream.addEventListener('answer.preview', (e) => {
            if (disposed) return
            const value: AnswerPreview | null = JSON.parse(e.data)
            setPreview(value ? { ...value, id } : null)
          })
          stream.onopen = () => {
            if (!disposed) setOffline(false)
          }
          stream.onerror = () => {
            stream?.close()
            stream = undefined
            if (!disposed) {
              setPreview(null)
              setOffline(true)
              timer = window.setTimeout(refresh, 1600)
            }
          }
        }
      } catch (e) {
        if (!disposed) {
          if (e instanceof ApiError && e.code === 'NOT_FOUND') {
            forget(id)
            return
          }
          setError(message(e))
          timer = window.setTimeout(refresh, 4000)
        }
      } finally {
        reading = false
        if (again) {
          again = false
          void refresh()
        }
      }
    }
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
      // The next inference may follow a tool result after the user changed rooms.
      // Retain only the originating stream, without updating the foreground chat.
      if (stream && localTurns.current.has(id) && isLocal(displayed?.id)) {
        const channel = stream
        const release = () => {
          clearTimeout(expiry)
          channel.close()
          background.current.delete(id)
        }
        // Bound idle time, not the duration of an active multi-step task.
        let expiry: number
        keepAlive = () => {
          clearTimeout(expiry)
          expiry = window.setTimeout(() => {
            localTurns.current.get(id)?.stop()
            localTurns.current.delete(id)
            release()
          }, 120000)
        }
        keepAlive()
        channel.onerror = null // Let EventSource reconnect while the chat is in the background.
        background.current.set(id, release)
      } else stream?.close()
    }
  }, [id, forget, modelRefresh])
  const draft =
    preview?.id === id &&
    snapshot?.task?.status === 'running' &&
    snapshot.task.taskId === preview.taskId &&
    snapshot.task.stepId === preview.stepId &&
    snapshot.messages.at(-1)?.seq === preview.messageSeq
      ? preview.text
      : null
  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: 'end' })
  }, [snapshot?.lastEventSeq, draft, page])
  const write = snapshot?.task?.write
  const locked = !!write && write.phase !== 'prepared'
  useEffect(() => {
    if (!desktop || page) return
    const shortcut = (event: KeyboardEvent) => {
      if (
        !event.metaKey ||
        event.altKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.isComposing ||
        event.repeat ||
        document.querySelector('dialog:modal')
      )
        return
      if (event.key.toLowerCase() === 'n') {
        event.preventDefault()
        if (!sending) select('')
      } else if (event.key === ',' && info.settings && !sending) {
        event.preventDefault()
        openPage('devices')
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [info.settings, select, sending, page, openPage])
  async function validateLocal(model: string) {
    const item = await findLocal(model)
    if (!item) {
      if (!id) refreshModel((v) => v + 1)
      throw Error('此模型只在保存它的客户端可用，或已被编辑或删除。请重新选择。')
    }
    const problem = localProblem(item.profile)
    if (problem) throw Error(problem)
  }
  const enableFileSetting = async (id: string, onError: (message: string) => void = setError) => {
    if (!panel || sending) return
    setSending(true)
    setError('')
    try {
      const change: PluginChange = { id, enabled: true, revision: panel.revision }
      updatePanel(await api<PluginPanel>('plugins', change))
      field.current?.focus()
    } catch (e) {
      onError(message(e))
      if (e instanceof ApiError && e.code === 'STALE_REVISION') await refreshPlugins()
    } finally {
      setSending(false)
    }
  }
  const filePlugins = { panel, refresh: refreshPlugins, enable: enableFileSetting }
  const selectDirectory = async (change: FileScopeChange) => {
    setSending(true)
    setError('')
    try {
      const model = preference.preview?.id
      if (model && isLocal(model)) await validateLocal(model)
      const url = id ? 'conversations/' + encodeURIComponent(id) + '/directory' : 'conversations/directory'
      const { conversationId } = await api<{ conversationId: string }>(
        url,
        id ? change : { ...change, ...preference.forCreation() },
      )
      if (!id && !fromUrl() && !currentPage()) {
        setTemporary(effort, conversationId)
        history.pushState(null, '', scoped('?chat=' + encodeURIComponent(conversationId)))
        setId(conversationId)
      } else if (id && fromUrl() === id) refreshModel((v) => v + 1)
      void refreshList()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DIRECTORY_CHANGED') {
        setError(message(e))
        refreshModel((v) => v + 1)
      }
      if (!id && e instanceof ApiError && ['STALE_REVISION', 'PROFILE_CHANGED'].includes(e.code))
        await session().then(updateModels)
      throw e
    } finally {
      setSending(false)
    }
  }
  const selectModel = async (change: ConversationModelChange) => {
    setSending(true)
    setError('')
    try {
      if (id) {
        await api('conversations/' + encodeURIComponent(id) + '/model', change)
        setTemporary(undefined)
        refreshModel((version) => version + 1)
      } else {
        const { conversationId } = await api<{ conversationId: string }>('conversations', { model: change })
        if (!fromUrl() && !currentPage()) {
          history.pushState(null, '', scoped('?chat=' + encodeURIComponent(conversationId)))
          setId(conversationId)
        }
        void refreshList()
      }
    } catch (e) {
      if (e instanceof ApiError && ['STALE_REVISION', 'PROFILE_CHANGED'].includes(e.code)) {
        setError('模型配置已改变，请核对当前模型后重新选择。')
        await session().then(updateModels)
      }
      throw e
    } finally {
      setSending(false)
    }
  }
  const profile = preference.loading ? 'loading' : (conversationModel?.profile ?? info.profile)
  const noModel = profile === 'unconfigured' || profile === 'unavailable'
  const needsModel = (input: string) =>
    noModel &&
    !['/stop', '/new'].includes(input.trim()) &&
    !(profile === 'unconfigured' && !remote && countExtension(input) !== null)
  const regular = (value: string) => !value.trim().startsWith('/') && !choices && countExtension(value.trim()) === null
  const send = async (value: string) => {
    if (locked || preference.loading || (id && !snapshot)) return
    const content = value.trim()
    if (!content || sending) return
    if (needsModel(content)) {
      setError(
        profile === 'unavailable' && isLocal(conversationModel?.id)
          ? '此模型只在保存它的客户端可用，或已被编辑或删除。请重新选择。'
          : '请先选择会话模型。',
      )
      return
    }
    setSending(true)
    if (content !== '/stop') follow.current = true
    setError('')
    let conversation = id
    let sendRoute = modelRouteId
    let turn: ReturnType<typeof localListener> | undefined
    const previous = localTurns.current.get(id)
    try {
      const local =
        !remote && isLocal(conversationModel?.id) && content !== '/stop' && content !== '/new'
          ? conversationModel?.id
          : null
      if (local) await validateLocal(local)
      if (!conversation) {
        const creation = preference.forCreation()
        const created = await api<{ conversationId: string; conversationModel?: ConversationModel }>(
          'conversations',
          creation,
        )
        if (creation.model) {
          const pinned = created.conversationModel
          if (
            !pinned?.id ||
            pinned.id !== creation.model.id ||
            !pinned.modelRouteId ||
            (!isLocal(pinned.id) &&
              serverBinding({ id: pinned.id, modelRouteId: pinned.modelRouteId }) !== preference.binding)
          )
            throw new ApiError('PROFILE_CHANGED')
          sendRoute = pinned.modelRouteId
        }
        conversation = created.conversationId
        setTemporary(effort, conversation)
        select(conversation, true, true)
      }
      if (local) {
        turn = localListener(
          'conversations/' + encodeURIComponent(conversation),
          local,
          content === '/compact',
          (reason) => {
            if (fromUrl() === conversation) setError(reason)
          },
        )
        localTurns.current.set(conversation, turn)
      }
      const references = regular(content) ? personal.references : {}
      const retryKey = JSON.stringify([content, references])
      const old = retry.current
      const clientMessageId =
        old?.conversation === conversation && old.text === retryKey ? old.clientMessageId : crypto.randomUUID()
      retry.current = { conversation, clientMessageId, text: retryKey }
      const reasoningEffort = effort ?? (local ? conversationModel?.reasoningEffort : undefined)
      await sendMessage(
        conversation,
        {
          clientMessageId,
          text: content,
          ...references,
          ...(reasoningEffort && !/^\/(?:new|stop|compact|retry|choose|skill)(?:\s|$)/.test(content)
            ? { reasoningEffort }
            : {}),
        },
        sendRoute,
        snapshot?.fileScope?.version,
      )
      if (turn || content === '/stop' || content === '/new') previous?.stop()
      if (content === '/stop' || content === '/new') localTurns.current.delete(conversation)
      retry.current = null
      if (regular(content)) personal.reset()
      if (content === text.trim()) setText('')
      void refreshList()
    } catch (e) {
      personal.changed(e)
      setError(message(e))
      if (turn) {
        turn.stop()
        if (previous) localTurns.current.set(conversation, previous)
        else localTurns.current.delete(conversation)
      }
      if (!content.startsWith('/')) setText(content)
      if (e instanceof ApiError && e.code === 'DIRECTORY_CHANGED') refreshModel((v) => v + 1)
      if (e instanceof ApiError && (e.code === 'PROFILE_CHANGED' || (!id && e.code === 'STALE_REVISION')))
        await session()
          .then(updateModels)
          .catch(() => setError('模型已变更，消息未发送。请刷新后核对模型。'))
    } finally {
      setSending(false)
      field.current?.focus()
    }
  }
  const running = snapshot?.task?.status === 'running'
  const waiting = snapshot?.task?.status === 'waiting_input'
  const demo = profile === 'demo'
  const settings = info.settings
  const deviceWaiting = snapshot?.task?.status === 'waiting_device'
  const card = snapshot?.task?.permission
  const choices = snapshot?.task?.fileChoices
  const canRetry = (waiting || deviceWaiting) && snapshot?.task?.retryAvailable
  const available = (id: string) => {
    if (id === 'calendar' && conversationModel?.deviceAllowed === false) return false
    if (
      ['files', 'reports'].includes(id) &&
      (snapshot?.fileScope ? snapshot.fileScope.state !== 'selected' : conversationModel?.deviceAllowed === false)
    )
      return false
    if (!panel) {
      if (!settings?.plugins.includes(id)) return false
      return id === 'writing' || settings.tools.some((t) => t.id.startsWith(id + '.') && t.bound)
    }
    const plugin = panel.plugins.find((p) => p.id === id)
    return plugin?.enabled && (!plugin.tools.length || plugin.tools.some((t) => t.enabled))
  }
  const clock = available('clock')
  const writing = available('writing')
  const destinations = conversationModel?.destinations ?? [
    ...new Set([settings?.destination, settings?.compact.destination].filter((d) => d && d !== 'local')),
  ]
  const weather = available('weather')

  const assistantPicker = (
    <select
      className="assistant-picker"
      aria-label="切换助手"
      value={assistant}
      disabled={sending}
      onChange={async (e) => {
        const next = e.target.value
        try {
          await api('assistant/leave', {})
          location.assign(location.pathname + (next === 'life' ? '?assistant=life' : ''))
        } catch (e) {
          setError(message(e))
        }
      }}
    >
      <option value="main">工作助手</option>
      <option value="life">生活助手</option>
    </select>
  )
  const pluginButton = settings && (
    <button className="plugins-shortcut" disabled={sending} onClick={() => openPage('plugins')}>
      <Puzzle />
      插件管理
    </button>
  )
  const deviceButton = settings && !remote && <DeviceWindow onModels={() => openPage('models')} />
  const macSettings = localCore && (
    <QuickMenu
      className="sidebar-settings"
      label="设置"
      disabled={sending || !settings}
      trigger={
        <>
          <SettingsIcon />
          设置<span>{remote ? '远端 · ' + remote.username : assistant === 'main' ? '工作助手' : '生活助手'}</span>
          <ChevronsUpDown />
        </>
      }
    >
      <label>当前助手{assistantPicker}</label>
      {empty && agents.available && (
        <label>
          新对话配置
          <select
            className="assistant-picker chat-source"
            aria-label="新对话使用的配置"
            disabled={sending}
            value={codex && source === 'direct' ? 'local' : source}
            onChange={(e) => chooseSource(e.target.value as ChatSource)}
          >
            <option value="local">本机 Codex</option>
            <option value="aria">独立 Codex</option>
            <option value="direct">原有模型</option>
          </select>
        </label>
      )}
      <hr />
      {personal.enabled && (
        <button
          className="memory-link"
          onClick={() => {
            personal.setFilter('all')
            openPage('personal')
          }}
        >
          <Bookmark />
          个人记忆
        </button>
      )}
      {pluginButton}
      {deviceButton}
      <button className="workspace-link" title={remote?.origin ?? '登录服务器'} onClick={() => openPage('workspace')}>
        <Server />
        <span>账号与服务器{remote && <small>{remote.username}</small>}</span>
      </button>
    </QuickMenu>
  )
  const historyRows = [
    ...items.map((item) => ({ updated: item.updated ?? 0, item, agent: null })),
    ...agents.items.map((agent) => ({ updated: agent.updated, item: null, agent })),
  ].sort((a, b) => b.updated - a.updated)
  const hasMessages = !!snapshot?.events.length
  const messages = new Map(snapshot?.messages.map((m) => [m.seq, m]))
  return (
    <>
      <MemoryOverlays personal={personal} />
      {page && settings && (
        <Suspense fallback={<LoaderCircle className="spin loading" />}>
          <Settings
            personal={personal}
            page={page}
            navigate={openPage}
            back={back}
            panel={panel}
            onPanel={updatePanel}
            codex={codex}
            currentModel={codex ? undefined : conversationModel}
            defaultBinding={preference.binding}
            chooseModel={(model) => {
              if (codex && !empty) {
                // An existing Codex thread always keeps its provider and history.
                select('')
                chooseSource('direct')
              } else {
                if (codex) chooseSource('direct')
                back()
              }
              requestModel({ id: model })
            }}
            localChanged={() => refreshModel((version) => version + 1)}
            onSession={updateModels}
            info={info}
          />
        </Suspense>
      )}
      <main hidden={!!page && !!settings} className={'workspace ' + (side ? 'open' : '')}>
        {!page && deleting && (
          <DeleteConversation
            item={deleting}
            cancel={() => setDeleting(null)}
            removed={(key) => {
              forget(key)
              changes.current?.postMessage(key)
            }}
          />
        )}
        {side && (
          <>
            <button className="scrim" aria-label="关闭会话列表" onClick={() => setSide(false)} />
            <aside>
              <header>
                <Brand />
                <button aria-label="收起侧栏" onClick={() => setSide(false)}>
                  <PanelLeft />
                </button>
              </header>
              <button className="new" onClick={() => select('')}>
                <Plus />
                新对话
              </button>
              <h2>最近对话</h2>
              <nav aria-label="最近对话">
                {agents.error && <small role="alert">{agents.error}</small>}
                {historyRows.map(({ item: i, agent }) =>
                  agent ? (
                    <AgentRow key={agent.id} s={agent} current={agentId} select={selectAgent} />
                  ) : (
                    <div
                      className={'conversation-row' + (id === i.conversationId ? ' selected' : '')}
                      key={i.conversationId}
                    >
                      <button
                        title={i.title}
                        aria-current={id === i.conversationId ? 'page' : undefined}
                        onClick={() => select(i.conversationId)}
                      >
                        <MessageCircle />
                        <span>{i.title}</span>
                      </button>
                      <button
                        className="delete-conversation"
                        title="删除对话"
                        disabled={sending || (locked && i.conversationId === id)}
                        aria-label={'删除对话 ' + i.title}
                        onClick={() => setDeleting(i)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  ),
                )}
                {!historyRows.length && <small className="empty-chats">对话会保存在这里</small>}
              </nav>
              {!localCore && pluginButton}
              {!localCore && deviceButton}
              <footer>
                {localCore ? (
                  macSettings
                ) : (
                  <button
                    className="personal-space"
                    aria-label="个人空间"
                    title="个人空间"
                    disabled={!settings || sending}
                    onClick={() => openPage('devices')}
                  >
                    <span className="avatar" aria-hidden="true">
                      我
                    </span>
                    个人空间
                    <Settings2 />
                  </button>
                )}
                {info.authMode === 'passkey' && (
                  <button title="退出登录" aria-label="退出登录" onClick={leave}>
                    <LogOut />
                  </button>
                )}
              </footer>
            </aside>
          </>
        )}
        {empty && source !== 'direct' && onMac && agents.available === undefined ? (
          <section className="room">
            {agents.error ? (
              <div className="agent-scope" role="alert">
                <p>无法确认本机 Codex 配置。{agents.error}</p>
                <div className="agent-actions">
                  <button onClick={() => chooseSource('direct')}>使用原有模型</button>
                  <button className="primary" onClick={() => window.dispatchEvent(new Event('codex-changed'))}>
                    重试
                  </button>
                </div>
              </div>
            ) : (
              <LoaderCircle className="spin loading" aria-label="正在检查本机配置" />
            )}
          </section>
        ) : codex ? (
          <CodexAgent
            personal={personal}
            openPersonal={() => openPage('personal')}
            key={agentKey}
            plugins={filePlugins}
            id={agentId || 'new'}
            side={side}
            showSide={() => setSide(true)}
            select={selectAgent}
            manageDevices={() => openPage('devices')}
            profile={source === 'aria' ? 'aria' : 'local'}
            text={text}
            setText={setText}
            busy={sending}
            setBusy={setSending}
            outerError={error}
            clearError={() => setError('')}
          />
        ) : (
          <section className={localCore && empty && !noModel ? 'room chat-start' : 'room'}>
            <header>
              {!side && (
                <button ref={sidebarButton} aria-label="展开侧栏" onClick={() => setSide(true)}>
                  <Menu />
                </button>
              )}
              {(!localCore || !empty) && (
                <>
                  <span className="title">{title}</span>
                  {!localCore && assistantPicker}
                  <ActivityTrigger open={showActivity} toggle={() => setShowActivity((open) => !open)} />
                </>
              )}
            </header>
            <div
              className={'dialog ' + (!hasMessages ? 'blank' : '')}
              onScroll={({ currentTarget: el }) => {
                follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
              }}
            >
              {!hasMessages && !id && (
                <Welcome>
                  <PendingItems personal={personal} open={() => openPage('personal')} />
                  {preference.loading ? (
                    <p role="status">正在读取默认模型…</p>
                  ) : noModel ? (
                    <>
                      <p>
                        {profile === 'unavailable'
                          ? '默认模型不可用，请在左下角重新选择或清除默认模型。'
                          : remote
                            ? '服务器未设置默认模型，请选择可用模型或联系管理员。'
                            : localCore
                              ? '请先选择或添加本机模型，也可以登录服务器使用远端工作区。'
                              : '尚未设置默认模型，请选择模型或前往模型管理。'}
                      </p>
                      <div className="workspace-actions">
                        {!remote && (
                          <button className="primary" onClick={() => openPage('models')}>
                            <Plus />
                            模型管理
                          </button>
                        )}
                        {localCore && (
                          <button onClick={() => openPage('workspace')}>
                            <Server />
                            {remote ? '账号与服务器' : '登录服务器'}
                          </button>
                        )}
                      </div>
                    </>
                  ) : localCore ? null : (
                    <>
                      <p>
                        {demo ? (
                          <>
                            试试下面的示例，或
                            <button
                              className="demo-preview"
                              disabled={sending}
                              onClick={() => void send('演示 Markdown')}
                            >
                              预览 Markdown 回复
                            </button>
                          </>
                        ) : (
                          '告诉我你的目标，或从下面的例子开始。'
                        )}
                      </p>
                      <div className="prompts">
                        {prompts
                          .filter((p) => (clock || p.icon !== Clock3) && (writing || p.icon !== Mail))
                          .map((p) => (
                            <button key={p.title} disabled={sending} onClick={() => void send(p.text)}>
                              <span>
                                <p.icon />
                                {p.title}
                                <ArrowUpRight />
                              </span>
                              {p.text}
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                </Welcome>
              )}
              {id && !snapshot && !error && <LoaderCircle className="spin loading" />}
              {snapshot && (
                <article aria-live="polite">
                  <Timeline
                    key={id}
                    events={snapshot.events}
                    renderMessage={(seq) => {
                      const m = messages.get(seq)
                      return !m ? null : m.role === 'user' ? (
                        <div className="user">
                          <p>{m.content}</p>
                        </div>
                      ) : (
                        <Answer
                          text={m.content}
                          remember={
                            personal.enabled
                              ? () =>
                                  personal.capture(m.content, {
                                    engine: 'chat',
                                    conversation: id,
                                    message: String(seq),
                                    title,
                                  })
                              : undefined
                          }
                        />
                      )
                    }}
                  />
                  {draft && <Answer text={draft} streaming />}
                  {!draft && !card && !write && (running || deviceWaiting) && (
                    <span className="agent-state" role="status">
                      <LoaderCircle className="spin" />
                      {deviceWaiting ? '等待电脑上线' : '正在处理'}
                    </span>
                  )}
                  {choices && <FilePicker key={choices.callId} choices={choices} send={send} sending={sending} />}
                  {waiting && canRetry && settings && !choices && (
                    <FileRecovery
                      openDirectory={() => directoryPicker.current?.open()}
                      send={send}
                      sending={sending}
                      events={snapshot.events}
                      openDevices={() => openPage('devices')}
                    />
                  )}
                  {write && <CalendarCard key={write.callId} card={write} id={id} />}
                  {card && <Approval key={card.requestId} card={card} id={id} />}
                  <div ref={bottom} />
                </article>
              )}
            </div>
            <div className="dock">
              {error && (
                <div className="error" role="alert">
                  {error}
                  <button onClick={() => setError('')}>
                    <X />
                  </button>
                </div>
              )}
              {canRetry && (
                <div className="retry-actions">
                  <button disabled={sending} onClick={() => void send('/retry')}>
                    {deviceWaiting ? '电脑已连接，继续' : choices ? '重新检索' : '重试当前步骤'}
                  </button>
                  <button disabled={sending} onClick={() => void send('/stop')}>
                    结束任务
                  </button>
                </div>
              )}
              {!remote && directoryVersion !== undefined && panel && (
                <FilePluginNotice
                  panel={panel}
                  disabled={sending || running || deviceWaiting || !!write || !!card}
                  enable={enableFileSetting}
                />
              )}
              <div className="composer">
                {regular(text) && <MemoryBadge personal={personal} disabled={sending} />}
                <textarea
                  ref={field}
                  autoFocus={desktop}
                  aria-label="发送消息"
                  disabled={locked}
                  readOnly={preference.loading}
                  aria-busy={preference.loading}
                  maxLength={32000}
                  value={text}
                  rows={2}
                  placeholder={
                    choices
                      ? '输入 grep 关键词，或从上方选择文件…'
                      : waiting
                        ? '补充信息，继续刚才的任务…'
                        : remote
                          ? '输入消息，或输入 / 查看命令'
                          : '输入消息，/ 查看命令，$ 选择技能'
                  }
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void send(text)
                    }
                  }}
                />
                {!remote && /^\$[a-z0-9-]*$/i.test(text) && (
                  <SkillSuggestions
                    query={text.slice(1).toLowerCase()}
                    select={(name) => {
                      setText('$' + name + ' ')
                      field.current?.focus()
                    }}
                  />
                )}
                {text === '/' && (
                  <div className="commands">
                    {[
                      ['/new', '结束当前任务'],
                      ['/compact', '压缩历史'],
                      ...(writing ? [['/skill writing.polish', '指定邮件润色']] : []),
                      ...(clock ? [['/skill clock.city', '指定世界时钟']] : []),
                      ...(available('files')
                        ? [
                            ['/skill files.lookup', '指定文件检索'],
                            ['count *', '统计授权目录中的文件数'],
                          ]
                        : []),
                      ...(available('reports') ? [['/skill reports.weekly', '指定周报摘要']] : []),
                      ...(available('calendar') ? [['/skill calendar.schedule', '指定日程安排']] : []),
                      ...(weather ? [['/skill weather.city', '指定实时天气']] : []),
                      ...(canRetry ? [['/retry', '重试当前步骤']] : []),
                      ['/stop', '停止处理'],
                    ].map(([cmd, label]) => (
                      <button key={cmd} onClick={() => setText(cmd!)}>
                        {cmd}
                        <span>{label}</span>
                        <ChevronRight />
                      </button>
                    ))}
                  </div>
                )}
                <div className="controls">
                  {!page && (
                    <ModelPicker
                      key={id}
                      current={conversationModel}
                      defaultBinding={preference.binding}
                      saveDefault={preference.save}
                      fallback={preference.loading ? '读取默认模型…' : demo ? '本地演示' : info.model}
                      routeId={modelRouteId}
                      disabled={sending || preference.loading || (!!id && !snapshot)}
                      active={running || waiting || deviceWaiting || !!write || !!card}
                      offline={offline}
                      select={selectModel}
                      requested={requestedModel}
                      clearRequest={() => requestModel(null)}
                      manage={() => openPage('models')}
                    />
                  )}
                  {!page && !remote && (
                    <EffortSelect
                      temporary
                      format={profile}
                      value={effort}
                      saved={conversationModel ? conversationModel.reasoningEffort : info.reasoningEffort}
                      disabled={
                        sending || running || waiting || deviceWaiting || !!write || !!card || (!!id && !snapshot)
                      }
                      change={(v) => setTemporary(v)}
                    />
                  )}
                  {!page && !remote && (
                    <DirectoryPicker
                      ref={directoryPicker}
                      plugins={filePlugins}
                      key={'dir-' + id}
                      current={snapshot?.fileScope}
                      defaultAllowed={conversationModel?.deviceAllowed !== false}
                      disabled={
                        sending || preference.loading || (!id && profile === 'unavailable') || (!!id && !snapshot)
                      }
                      active={running || waiting || deviceWaiting || !!write || !!card}
                      stop={canRetry && !write && !card ? () => send('/stop') : undefined}
                      select={selectDirectory}
                      manage={() => openPage('devices')}
                    />
                  )}
                  <span className={running || card || write || deviceWaiting || waiting ? 'task-hint' : 'key-hint'}>
                    {write
                      ? write.phase === 'prepared'
                        ? '等待确认'
                        : write.phase === 'reconciling'
                          ? '待核对'
                          : '等待回执'
                      : card
                        ? '等待授权'
                        : deviceWaiting
                          ? '等待电脑上线'
                          : waiting
                            ? '等待补充'
                            : running
                              ? '正在处理'
                              : 'Shift + Enter 换行'}
                  </span>
                  {id && !noModel && !write && !running && !card && !deviceWaiting && (
                    <button
                      aria-label="压缩上下文"
                      title="压缩上下文"
                      className="compact-action"
                      disabled={sending}
                      onClick={() => void send('/compact')}
                    >
                      <FoldVertical />
                      <span className="label">压缩上下文</span>
                    </button>
                  )}
                  {running && !locked && (
                    <button className="stop" disabled={sending} onClick={() => void send('/stop')}>
                      <Square />
                      停止
                    </button>
                  )}
                  <button
                    className="send"
                    aria-label="发送"
                    disabled={
                      sending || preference.loading || locked || (!!id && !snapshot) || !text.trim() || needsModel(text)
                    }
                    onClick={() => void send(text)}
                  >
                    {sending ? <LoaderCircle className="spin" /> : <ArrowUp />}
                  </button>
                </div>
              </div>
              <div className="note">
                {remote && (
                  <>
                    远端 · {remote.username} · {remote.origin}　
                  </>
                )}
                {preference.loading
                  ? '正在核对新对话默认模型…'
                  : profile === 'unconfigured'
                    ? localCore && !remote
                      ? '未选择模型，可用 count * 统计会话目录文件。'
                      : '未选择模型，消息不会发送。'
                    : conversationModel?.profile === 'unavailable'
                      ? '当前模型不可用，请重新选择。'
                      : destinations.length
                        ? '对话或摘要将发送至 ' + destinations.join('、') + '。'
                        : '本地演示不会调用外部模型。'}
                {weather ? '天气查询会向 Open-Meteo 发送城市坐标。' : ''}
              </div>
            </div>
          </section>
        )}
        {!codex && !page && showActivity && (
          <ConversationActivity
            key={id}
            id={id}
            title={title}
            snapshot={snapshot}
            requests={requests}
            offline={offline}
            error={error}
            close={() => setShowActivity(false)}
          />
        )}
      </main>
    </>
  )
}

function App() {
  const [info, setInfo] = useState<SessionInfo>()
  const [failure, setFailure] = useState('')
  useEffect(() => {
    const refresh = () => {
      initializeWorkspace()
        .then(() => session())
        .then(setInfo)
        .catch((e) => setFailure(message(e)))
    }
    refresh()
    window.addEventListener('signed-out', refresh)
    const expired = () => setFailure(message(new ApiError('WORKSPACE_EXPIRED')))
    window.addEventListener('workspace-expired', expired)
    return () => {
      window.removeEventListener('signed-out', refresh)
      window.removeEventListener('workspace-expired', expired)
    }
  }, [])
  if (failure && remote)
    return (
      <main className="workspace-failure">
        <button onClick={() => location.reload()}>重新连接</button>
        <WorkspaceSettings failure={failure} />
      </main>
    )
  if (failure)
    return (
      <div className="loading">
        {failure}
        <button onClick={() => location.reload()}>重新连接</button>
      </div>
    )
  if (!info) return <LoaderCircle className="spin loading" />
  return info.authenticated ? (
    <Chat
      info={info}
      onSession={setInfo}
      leave={() => {
        session('logout', {})
          .then(setInfo)
          .catch((e) => setFailure(message(e)))
      }}
    />
  ) : (
    <SignIn info={info} enter={setInfo} />
  )
}

createRoot(document.getElementById('root')!).render(
  (window as Window & { __ARIA_MIGRATION__?: boolean }).__ARIA_MIGRATION__ === true ? <Migration /> : <App />,
)
