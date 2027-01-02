import { type ConnectionIssue, retryDelay, terminalReadError, useNotice } from './Feedback'
import { CommandPalette } from './CommandPalette'
import { contextSize } from './efficiency'
import type { Board } from '@aria/contracts/workflows'
import { TaskCenter, type TaskTarget } from '../flows/TaskCenter'
import { TaskList } from './TaskList'
import { taskItems, type TaskItem } from './task-items'
import { composing } from '../dialog'
import { SendConfirm } from './SendConfirm'
import { sendImpact, taskPrompt, uncertainCommand } from './task-prompt'
import { lazy, Suspense, useMemo, useCallback, useEffect, useRef, useState } from 'react'
import {
  Bookmark,
  Folder,
  SlidersHorizontal,
  ChevronsUpDown,
  ChartNoAxesColumn,
  Ellipsis,
  LoaderCircle,
  Menu,
  SquarePen,
  Puzzle,
  Server,
  Settings as SettingsIcon,
} from 'lucide-react'
import type { ProjectMode, ReasoningEffort } from '@aria/contracts'
import { countExtension } from '@aria/contracts/file-count'
import type { DirectoryDraft } from '../DirectoryPicker'
import { CodexAgent, useAgentHistory } from '../CodexAgent'
import { localCore, remote } from '../api'
import { conversationEvents } from '../conversation-events'
import { HistoryDialog, HistoryActions, organize, type HistoryAction, type HistoryControls } from './HistoryActions'
import {
  displayAttempts,
  displayModel,
  effortWarning,
  findLocal,
  isLocal,
  localListener,
  localProblem,
  unavailableLocalModel,
} from '../local-model'
import { QuickMenu } from '../QuickMenu'
import { serverBinding, useNewChatModel } from '../new-chat-model'
import { api, sendMessage, assistant, scoped, ApiError, message, session } from '../api'
import { currentPage, pushPage, returnToChat, type SpacePage } from '../space'
import { useHandoff } from '../handoff/useHandoff'
import { HandoffDialog } from '../handoff/HandoffDialog'
import { useTrace } from '../trace/useTrace'
import { desktop } from '../desktop-settings'
import { MemoryOverlays, useMemoryPlugin } from '../plugins/memory'
import type {
  HandoffEnd,
  HandoffStatus,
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
import { agentFromUrl, continueConversation, fromUrl, modelPreferences } from './source'
import { codexProfile, retiredGateway } from '../model-preferences'
import type { PickerControl } from '../ModelPicker'
import type { Option } from '../model-options'
import { reasoningFor, relayEfforts } from '@aria/contracts/reasoning'
import { ChatSidebar } from './ChatSidebar'
import { useHistoryFavorites } from './history-favorites'
import { ChatWelcome } from './ChatWelcome'
import { ChatMessages } from './ChatMessages'
import { ChatComposer } from './ChatComposer'
import { directPending } from '../trace/pending'

const Settings = lazy(() => import('../Settings').then(({ Settings }) => ({ default: Settings })))

export function Chat({ info, onSession }: { info: SessionInfo; onSession: (s: SessionInfo) => void }) {
  const [panel, setPanel] = useState<PluginPanel>()
  const updatePanel = useCallback((next: PluginPanel) => {
    setPanel((current) => (current && current.revision > next.revision ? current : next))
  }, [])
  const [preview, setPreview] = useState<(AnswerPreview & { id: string }) | null>(null)
  const follow = useRef(true)
  const [page, setSpace] = useState(currentPage)
  const [editing, setEditing] = useState<HistoryAction | null>(null)
  const changes = useRef<BroadcastChannel | null>(null)
  const listVersion = useRef(0)
  const [items, setItems] = useState<ConversationItem[]>([])
  const [id, setId] = useState(fromUrl)
  const [stepLimit, setStepLimit] = useState(() => modelPreferences().stepLimit())
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (!e.key || e.key.startsWith('aria.step-limit.')) setStepLimit(modelPreferences().stepLimit())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  const sourceDrafts = useRef(new Map<string, string>())
  const [agentId, setAgentId] = useState(agentFromUrl)
  const onMac = localCore && !remote
  const [lookup, setLookup] = useState<{ id: string; agent: boolean; query: string }>()
  const [palette, showPalette] = useState(false)
  const [canSwitch, enableSwitch] = useState(false)
  function commands() {
    enableSwitch(!!document.querySelector('.workspace .model-trigger:enabled'))
    showPalette(true)
  }
  const [board, setBoard] = useState<Board>()
  const report = useCallback((next: Board) => {
    setBoard((current) => (current && current.revision >= next.revision ? current : next))
  }, [])
  useEffect(() => {
    function open(e: KeyboardEvent) {
      if (
        e.key.toLowerCase() !== 'k' ||
        !(e.metaKey || e.ctrlKey) ||
        e.shiftKey ||
        e.altKey ||
        e.repeat ||
        composing(e) ||
        document.querySelector('dialog:modal')
      )
        return
      e.preventDefault()
      commands()
    }
    window.addEventListener('keydown', open)
    return () => window.removeEventListener('keydown', open)
  }, [])
  const [taskTarget, showTasks] = useState<TaskTarget>()
  const agents = useAgentHistory(onMac)
  const tasks = useMemo(() => taskItems(items, agents.items, board), [items, agents.items, board])
  const [loaded, setLoaded] = useState<{ id: string; snapshot: ChatSnapshot; requests: ModelAttempt[] }>()
  // 切换会话的首帧也必须匹配，不能等到 effect 清理后才隐藏旧数据。
  const current = loaded?.id === id ? loaded : undefined
  const snapshot = current?.snapshot
  const [drawer, setDrawer] = useState<{ scope: string; view: 'manage' | 'checkpoint' | 'rollback' }>()
  const projectScope =
    onMac &&
    !page &&
    !agentId &&
    snapshot?.project &&
    snapshot.fileScope?.state === 'selected' &&
    snapshot.fileScope.directories?.length === 1
      ? JSON.stringify([id, snapshot.fileScope.version, snapshot.task?.taskId])
      : undefined
  useEffect(() => {
    setDrawer(undefined)
  }, [projectScope])
  const openProject = projectScope
    ? (view: 'manage' | 'checkpoint' | 'rollback' = 'manage') => setDrawer({ scope: projectScope, view })
    : undefined
  const [modeDraft, setModeDraft] = useState<{ id: string; mode: ProjectMode }>()
  const activeMode =
    snapshot?.task && !['completed', 'cancelled', 'failed'].includes(snapshot.task.status)
      ? snapshot.task.projectMode
      : undefined
  const projectMode =
    snapshot?.task?.status === 'running' && activeMode
      ? activeMode
      : modeDraft?.id === id
        ? modeDraft.mode
        : (activeMode ?? 'auto')
  const currentItem = items.find((i) => i.conversationId === id)
  const [agentLinks, setAgentLinks] = useState<HandoffStatus[]>()
  const engine = agentId ? 'codex' : 'direct'
  const sourceLinks = agentId ? agents.items.find((a) => a.id === agentId)?.handoffs : currentItem?.handoffs
  const transfer = useHandoff(
    engine,
    agentId || id,
    openLinked,
    sourceLinks,
    agentId ? agentLinks : snapshot?.handoffs,
    () => {
      if (engine === 'direct') {
        setLoaded(undefined)
        refreshModel((version) => version + 1)
      }
      setError('')
    },
  )
  const awaitingHandoff = !!transfer.incoming?.awaitingMessage
  const personal = useMemoryPlugin(onMac, panel, info.settings, agentId || id, awaitingHandoff)
  const resetPersonal = personal.reset
  const [agentKey, resetAgent] = useState(0)
  const empty = !id && !agentId
  const [pendingDirectory, setPendingDirectory] = useState<DirectoryDraft>()
  const directoryDraft = empty ? { value: pendingDirectory, set: setPendingDirectory } : undefined
  const files = directoryDraft?.value?.scope ?? snapshot?.fileScope
  const [modelRefresh, refreshModel] = useState(0)
  const preference = useNewChatModel(empty, info.modelRouteId, modelRefresh, agents.error ? false : agents.available)
  const source = codexProfile(preference.choice)
  const codex = !!agentId || (empty && !preference.loading && !!source && !preference.preview && onMac)
  const [showTrace, setShowTrace] = useState(false)
  const selectAgent = useCallback(
    (key: string, created = false) => {
      history.pushState(null, '', scoped(key ? '?agent=' + encodeURIComponent(key) : location.pathname))
      setSpace(currentPage())
      setPendingDirectory(undefined)
      setId('')
      if (!created) {
        resetPersonal()
        resetAgent((v) => v + 1)
        setAgentLinks(undefined)
        setText(sourceDrafts.current.get('codex:' + key) ?? '')
      }
      setError('')
      setAgentId(key)
      setShowTrace(false)
      setEditing(null)
      if (innerWidth <= 760) setSide(false)
    },
    [resetPersonal],
  )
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
  const effort = id
    ? awaitingHandoff
      ? transfer.incoming?.effort
      : overrides.get(effortKey(id))
    : relayEfforts(conversationModel?.profile ?? info.profile).find((e) => e === preference.choice?.effort)
  function setTemporary(value: ReasoningEffort | undefined, target = id, modelKey = effortKey(target)) {
    const key = modelKey
    setOverrides((current) => {
      const next = new Map(current)
      if (!id && target) next.delete(effortKey(''))
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    })
  }
  const modelPicker = useRef<{ open: () => void }>(null)
  const scopeRefresh = useRef<(() => void) | null>(null)
  const directoryPicker = useRef<{ open: () => void }>(null)
  const [requestedModel, requestModel] = useState<string | null>(null)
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
  const title = currentItem?.title ?? (id ? '当前对话' : '新对话')
  const [text, setText] = useState('')
  const draftKey = engine + ':' + (agentId || id)
  useEffect(() => {
    if (!text) sourceDrafts.current.delete(draftKey)
    else if (transfer.links.length || sourceDrafts.current.has(draftKey)) sourceDrafts.current.set(draftKey, text)
  }, [draftKey, transfer.links, text])
  function openLinked(end: HandoffEnd, inline = false) {
    setShowTrace(false)
    if (inline) {
      const next = end.engine + ':' + end.conversationId
      if (text) sourceDrafts.current.set(next, text)
      sourceDrafts.current.delete(draftKey)
      continueConversation(end)
      select(fromUrl(), false)
      return
    }
    if (text) sourceDrafts.current.set(draftKey, text)
    if (end.engine === 'codex') selectAgent(end.conversationId)
    else select(end.conversationId)
  }
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [disconnected, connection] = useState<ConnectionIssue>()
  const offline = !!disconnected
  const { notice, notify } = useNotice()
  const prompt = transfer.frozen ? undefined : taskPrompt(snapshot, projectMode, onMac, files)
  const pendingFind =
    lookup && lookup.agent === !!agentId && lookup.id === (agentId || id) && !page
      ? { query: lookup.query, consume: () => setLookup(undefined) }
      : undefined
  useEffect(() => {
    if (lookup && !pendingFind) setLookup(undefined)
  }, [lookup, agentId, id, page])
  const trace = useTrace({
    pendingFind: agentId ? undefined : pendingFind,
    pending: directPending(snapshot?.task, prompt),
    engine: 'direct',
    id,
    snapshot,
    transfer,
    requests,
    offline,
    error,
    hasTabs: !codex && (!localCore || !empty),
    active: showTrace && !page,
    setActive: setShowTrace,
  })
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
  const [listError, setListError] = useState('')
  const clearFeedback = () => {
    if (error) setError('')
    else setListError('')
  }
  const refreshList = useCallback(async () => {
    const version = ++listVersion.current
    try {
      const items = await api<ConversationItem[]>('conversations')
      if (version === listVersion.current) {
        setItems(items)
        setListError('')
      }
    } catch (e) {
      if (version === listVersion.current) setListError(message(e))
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
    window.addEventListener('handoff-changed', refreshList)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('handoff-changed', refreshList)
    }
  }, [refreshList, refreshPlugins])
  const select = useCallback(
    (next: string, push = true, keepSelection = false) => {
      setPendingDirectory(undefined)
      if (!keepSelection) {
        resetPersonal()
        setModeDraft(undefined)
      }
      if (push) {
        history.pushState(null, '', scoped(next ? '?chat=' + encodeURIComponent(next) : location.pathname))
        setSpace(currentPage())
      }
      if (next !== fromUrl() && !push) return
      if (!next) {
        if (push) setShowTrace(false)
        preference.reset()
      }
      setAgentId(agentFromUrl())
      resetAgent((v) => v + 1)
      setId((prev) => (prev === next ? prev : next))
      setError('')
      setAgentLinks(undefined)
      setText(sourceDrafts.current.get(agentFromUrl() ? 'codex:' + agentFromUrl() : 'direct:' + next) ?? '')
      if (innerWidth <= 760) setSide(false)
      field.current?.focus()
    },
    [resetPersonal, preference.reset],
  )
  useEffect(() => {
    const listener = () => {
      setSpace(currentPage())
      if (fromUrl() !== id || agentFromUrl() !== agentId) select(fromUrl(), false)
    }
    window.addEventListener('popstate', listener)
    return () => window.removeEventListener('popstate', listener)
  }, [select, id, agentId])
  const sidebarButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const openPage = useCallback((next: SpacePage) => {
    if (!currentPage() && document.activeElement instanceof HTMLElement)
      returnFocus.current =
        (document.activeElement.closest('.quick-menu') &&
          document.querySelector<HTMLElement>('.settings-shortcuts[aria-expanded=true]')) ||
        document.activeElement
    if (remote && next !== 'plugins') next = 'workspace'
    pushPage(next)
    setSpace(currentPage())
    if (innerWidth <= 760) setSide(false)
  }, [])
  useEffect(() => {
    if (!desktop) return
    const settings = () => {
      // Menus and pickers dismiss on the same event. Leave editors and confirmations intact.
      if (!document.querySelector('dialog:modal:not([data-anchored-picker])')) openPage('settings')
    }
    const models = () => openPage('models')
    const workspace = () => openPage('workspace')
    window.addEventListener('aria-open-settings', settings)
    window.addEventListener('aria-open-workspace', workspace)
    window.addEventListener('aria-open-models', models)
    document.documentElement.dataset.settings = 'ready'
    return () => {
      delete document.documentElement.dataset.settings
      window.removeEventListener('aria-open-settings', settings)
      window.removeEventListener('aria-open-workspace', workspace)
      window.removeEventListener('aria-open-models', models)
    }
  }, [openPage])
  const back = useCallback(() => {
    returnToChat()
    setSpace(currentPage())
  }, [])
  useEffect(() => {
    if (!page) return
    const escape = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !composing(e) &&
        !e.defaultPrevented &&
        !e.repeat &&
        !document.querySelector('dialog:modal')
      )
        back()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [page, back])
  useEffect(() => {
    if (!desktop) return
    const returnChat = () => {
      if (currentPage() && !document.querySelector('dialog:modal:not([data-anchored-picker])')) back()
    }
    window.addEventListener('aria-return-chat', returnChat)
    return () => window.removeEventListener('aria-return-chat', returnChat)
  }, [back])
  useEffect(() => {
    if (page !== 'models') requestModel(null)
    if (page) {
      setShowTrace(false)
      setEditing(null)
    } else if (returnFocus.current) {
      const target = returnFocus.current
      returnFocus.current = null
      if (target.isConnected && target !== document.body) target.focus({ preventScroll: true })
      else (sidebarButton.current ?? field.current)?.focus({ preventScroll: true })
    }
  }, [page])
  const refreshHistory = useCallback(
    (agent: boolean) => {
      if (agent) window.dispatchEvent(new Event('codex-changed'))
      else void refreshList()
    },
    [refreshList],
  )
  useEffect(() => {
    if (!side || page) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshList()
    }, 8000)
    return () => clearInterval(timer)
  }, [side, page, refreshList])
  useEffect(() => {
    if (id) void refreshList()
  }, [id, snapshot?.task?.status, snapshot?.task?.permission?.requestId, refreshList])
  const [locating, locate] = useState<{ id: string; agent: boolean }>()
  useEffect(() => {
    if (!locating) return
    if ((locating.agent ? agentId : id) !== locating.id || page) {
      locate(undefined)
      return
    }
    const root = document.querySelector<HTMLElement>('.workspace:not([hidden])')
    if (!root) return
    function focusPending() {
      const target = Array.from(root!.querySelectorAll<HTMLElement>('[data-pending],.agent-retry,.step-pause')).find(
        (node) => node.getClientRects().length > 0,
      )
      if (!target) return false
      target.tabIndex = -1
      target.focus({ preventScroll: true })
      target.scrollTop = 0
      target.scrollIntoView({ block: 'center' })
      locate(undefined)
      return true
    }
    if (focusPending()) return
    const observer = new MutationObserver(() => {
      if (focusPending()) observer.disconnect()
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'data-pending'],
    })
    const timer = window.setTimeout(() => locate(undefined), 8000)
    return () => {
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [locating, id, agentId, page])
  const favorites = useHistoryFavorites(items, agents.items)
  const removeFavorite = favorites.remove
  const forget = useCallback(
    (removedId: string, agent = false) => {
      removeFavorite((agent ? 'codex:' : 'direct:') + removedId)
      setEditing((prev) => {
        if (!prev) return null
        const item = prev.item
        const matches = 'id' in item ? agent && item.id === removedId : !agent && item.conversationId === removedId
        return matches ? null : prev
      })
      if (!agent) {
        localTurns.current.get(removedId)?.stop()
        localTurns.current.delete(removedId)
        background.current.get(removedId)?.()
        listVersion.current++
        setItems((prev) => prev.filter((item) => item.conversationId !== removedId))
        if (retry.current?.conversation === removedId) retry.current = null
      }
      if ((agent ? agentFromUrl() : fromUrl()) === removedId) {
        const url = new URL(location.href)
        url.searchParams.delete('agent')
        url.searchParams.delete('chat')
        history.replaceState(history.state, '', url)
        setShowTrace(false)
        setLoaded(undefined)
        select('', false)
      }
      sourceDrafts.current.delete((agent ? 'codex:' : 'direct:') + removedId)
      refreshHistory(agent)
      refreshHistory(!agent)
      if (agent) refreshModel((v) => v + 1)
    },
    [select, refreshHistory, removeFavorite],
  )
  const edited = useCallback(
    ({ item, kind }: HistoryAction, removedSegments: string[] = []) => {
      for (const key of removedSegments) removeFavorite(key)
      notify(kind === 'delete' ? '对话已删除' : '对话已重命名')
      setEditing(null)
      const agent = 'id' in item
      const removed = kind === 'delete' ? (agent ? item.id : item.conversationId) : undefined
      if (removed) forget(removed, agent)
      else refreshHistory(agent)
      changes.current?.postMessage({ agent, removed })
    },
    [forget, refreshHistory, removeFavorite, notify],
  )
  const controls: HistoryControls = {
    favorites,
    edit: setEditing,
    async archive(item) {
      const agent = 'id' in item
      try {
        await organize(item, { archived: !item.archived })
        notify(item.archived ? '已恢复到最近对话' : '对话已归档')
        changes.current?.postMessage({ agent })
      } finally {
        refreshHistory(agent)
      }
    },
  }
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('aria-history:' + assistant + ':' + (remote?.id ?? 'local'))
    changes.current = channel
    channel.onmessage = (e) => {
      if (typeof e.data?.agent !== 'boolean') return
      if (typeof e.data.removed === 'string' && e.data.removed) forget(e.data.removed, e.data.agent)
      else refreshHistory(e.data.agent)
    }
    return () => {
      changes.current = null
      channel.close()
    }
  }, [forget, refreshHistory])
  useEffect(() => {
    setLoaded(undefined)
    setPreview(null)
    follow.current = true
    connection(undefined)
    if (!id) return
    background.current.get(id)?.()
    const url = 'conversations/' + encodeURIComponent(id)
    let disposed = false,
      stream: ReturnType<typeof conversationEvents> | undefined,
      reading = false,
      again = false
    let timer: number | undefined
    let attempts = 0,
      stopped = false
    function reconnect(reason: string) {
      setPreview(null)
      connection({ reason })
      clearTimeout(timer)
      timer = window.setTimeout(refresh, retryDelay(attempts++))
    }
    let last = 0
    let keepAlive: (() => void) | undefined
    // Reconnecting an event stream must not silently retarget an unsent draft.
    const attemptNames = new Map<string, string>()
    let displayed: ChatSnapshot['conversationModel']
    let displayedFiles: ChatSnapshot['fileScope'] | null
    async function refresh() {
      if (disposed || stopped) return
      if (reading) {
        again = true
        return
      }
      clearTimeout(timer)
      reading = true
      try {
        const [snap, calls] = await Promise.all([api<ChatSnapshot>(url), api<ModelAttempt[]>(url + '/requests')])
        if (disposed || stopped) return
        if (!displayed && snap.conversationModel)
          displayed = remote ? snap.conversationModel : await displayModel(snap.conversationModel)
        if (disposed) return
        const requests = remote ? calls : await displayAttempts(calls, attemptNames)
        if (disposed) return
        if (displayedFiles === undefined) displayedFiles = snap.fileScope ?? null
        // Only an authenticated removal may narrow a live draft. A manual
        // selection or a new target still requires cross-window review.
        if (
          onMac &&
          snap.fileScope?.pruned &&
          displayedFiles?.directories &&
          snap.fileScope.version > displayedFiles.version
        ) {
          const next = snap.fileScope
          const before = displayedFiles.directories
          if (
            next.state === 'revoked' ||
            (next.state === 'selected' &&
              next.directories?.length &&
              next.directories.length < before.length &&
              next.directories.every((d) =>
                before.some((prev) => prev.identity === d.identity && prev.rootId === d.rootId && prev.path === d.path),
              ))
          )
            displayedFiles = next
        }
        if ((snap.fileScope?.version ?? 0) !== (displayedFiles?.version ?? 0)) {
          setError('读取目录已变更，请重新打开会话核对。')
          if (displayedFiles) snap.fileScope = displayedFiles
          else delete snap.fileScope
        }
        setLoaded({ id, snapshot: displayed ? { ...snap, conversationModel: displayed } : snap, requests })
        if (stream) {
          connection(undefined)
          attempts = 0
        }
        last = snap.lastEventSeq
        if (!stream) {
          const channel = conversationEvents(url, last)
          stream = channel
          function interrupt() {
            if (stream !== channel) return
            channel.close()
            stream = undefined
            if (!disposed) reconnect('对话更新中断。')
          }
          // Only the tab that initiated a local turn may spend its local credentials.
          stream.addEventListener('model.local', (event) => {
            if (stream !== channel) return
            keepAlive?.()
            localTurns.current.get(id)?.receive(event)
          })
          stream.onmessage = (e) => {
            if (stream !== channel) return
            const turn = localTurns.current.get(id)
            if (turn) {
              let type: unknown
              try {
                type = JSON.parse(e.data).type
              } catch {
                interrupt()
                return
              }
              if (typeof type !== 'string') {
                interrupt()
                return
              }
              if (turn.finished(type)) {
                localTurns.current.delete(id)
                if (disposed) background.current.get(id)?.()
              }
            }
            if (Number(e.lastEventId) > last) void refresh()
          }
          stream.addEventListener('answer.preview', (e) => {
            if (disposed || stream !== channel) return
            let value: AnswerPreview | null
            try {
              value = JSON.parse(e.data)
            } catch {
              interrupt()
              return
            }
            if (value !== null && typeof value.text !== 'string') {
              interrupt()
              return
            }
            setPreview(value ? { ...value, id } : null)
          })
          stream.onopen = () => {
            if (!disposed && stream === channel) {
              connection(undefined)
              attempts = 0
            }
          }
          stream.onerror = interrupt
        }
      } catch (e) {
        if (!disposed) {
          if (e instanceof ApiError && e.code === 'NOT_FOUND') {
            stopped = true
            forget(id)
            return
          }
          if (terminalReadError(e)) {
            stopped = true
            stream?.close()
            stream = undefined
            connection({ reason: message(e), stopped: true })
            setLoaded(undefined)
            setPreview(null)
            again = false
            return
          }
          reconnect(message(e))
        }
      } finally {
        reading = false
        if (again) {
          again = false
          void refresh()
        }
      }
    }
    function online() {
      if (attempts) void refresh()
    }
    window.addEventListener('online', online)
    scopeRefresh.current = () => {
      stopped = false
      void refresh()
    }
    void refresh()
    return () => {
      window.removeEventListener('online', online)
      scopeRefresh.current = null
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
  }, [snapshot?.lastEventSeq, draft, page, transfer.timeline.segments])
  const write = snapshot?.task?.write
  const locked = !!write && write.phase !== 'prepared'
  useEffect(() => {
    if (!desktop) return
    const shortcut = (event: KeyboardEvent) => {
      if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || composing(event) || event.repeat) return
      if (!page && event.key.toLowerCase() === 'n' && !document.querySelector('dialog:modal')) {
        event.preventDefault()
        if (!sending) select('')
      } else if (event.key === ',' && info.settings && !sending) {
        event.preventDefault()
        window.dispatchEvent(new Event('aria-open-settings'))
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [info.settings, select, sending, page, openPage])
  async function validateLocal(model: string) {
    const item = await findLocal(model)
    if (!item) {
      if (!id) refreshModel((v) => v + 1)
      throw Error(unavailableLocalModel)
    }
    const problem = localProblem(item.profile)
    if (problem) throw Error(problem)
    const selected = effort ?? item.profile.reasoningEffort
    const warning = effortWarning(reasoningFor(item.profile), selected, item.profile.maxOutputTokens)
    if (warning) throw Error(warning)
    return item.profile.reasoningEffort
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
    if (transfer.frozen || !id) return
    setSending(true)
    setError('')
    try {
      await api('conversations/' + encodeURIComponent(id) + '/directory', change)
      if (fromUrl() === id) refreshModel((v) => v + 1)
      void refreshList()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DIRECTORY_CHANGED') {
        setError(message(e))
        refreshModel((v) => v + 1)
      }
      throw e
    } finally {
      setSending(false)
    }
  }
  const selectModel = async (
    change: ConversationModelChange | undefined,
    nextEffort: ReasoningEffort | undefined,
    target: Option,
  ) => {
    const { providerId, model, binding, direct } = target
    if (!direct || transfer.frozen || awaitingHandoff) return
    if (!id) {
      const choice = { providerId, model, ...(binding && { binding }), ...(nextEffort && { effort: nextEffort }) }
      preference.choose(providerId === 'assistant' && !nextEffort ? null : choice)
      setError('')
      return
    }
    setSending(true)
    setError('')
    try {
      if (change) {
        await api('conversations/' + encodeURIComponent(id) + '/model', change)
        setTemporary(undefined)
        refreshModel((version) => version + 1)
      }
      setTemporary(
        nextEffort,
        id,
        JSON.stringify([id, direct.id, model || direct.profile.model, direct.profile.format]),
      )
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
  const impact = sendImpact(snapshot)
  const [pendingSend, setPendingSend] = useState<{ id: string; key: string; value: string }>()
  const confirming =
    pendingSend && pendingSend.id === id && pendingSend.key === impact?.key && !page && !transfer.frozen && !sending
  useEffect(() => {
    if (pendingSend && !confirming) setPendingSend(undefined)
  }, [pendingSend, confirming])
  const send = async (value: string, upgrade?: 'modify' | 'verify', confirmed?: string, regenerate = false) => {
    if (
      locked ||
      (transfer.frozen && !(transfer.status?.status === 'pending' && value === '/stop')) ||
      preference.loading ||
      (id && !snapshot)
    )
      return
    const content = value.trim()
    if (!content || sending) return
    if (uncertainCommand(snapshot) && content !== '/stop' && content !== '/new') {
      setError('命令回执未知，请先核对结果并结束任务。')
      return
    }
    if (content === '/retry' && !canRetry) {
      setError('当前没有可重试的步骤。')
      return
    }
    if (content === '/retry' && projectMode !== (activeMode ?? 'auto')) {
      setError('重试会沿用原任务模式。请恢复原模式后重试，或发送新消息使用所选模式。')
      return
    }
    const continueId = content === '/continue' ? snapshot?.task?.stepBudget?.continueId : undefined
    if (content === '/continue' && !continueId) {
      setError('当前没有因达到步数上限而暂停的任务。')
      return
    }
    if (needsModel(content)) {
      setError(
        profile === 'unavailable' && isLocal(conversationModel?.id) ? unavailableLocalModel : '请先选择会话模型。',
      )
      return
    }
    if (
      impact &&
      !upgrade &&
      !['/stop', '/continue', '/retry', '/compact', '/new'].includes(content) &&
      confirmed !== impact.key
    ) {
      setPendingSend({ id, key: impact.key, value })
      return
    }
    setSending(true)
    if (content !== '/stop') follow.current = true
    setError('')
    let conversation = id
    let sendRoute = modelRouteId
    let fileVersion = snapshot?.fileScope?.version
    let turn: ReturnType<typeof localListener> | undefined
    const previous = localTurns.current.get(id)
    try {
      const local =
        !remote && isLocal(conversationModel?.id) && content !== '/stop' && content !== '/new'
          ? conversationModel?.id
          : null
      const localDefault = local ? await validateLocal(local) : undefined
      if (!conversation) {
        const creation = preference.forCreation()
        const grant = directoryDraft?.value?.change
        const created = await api<{ conversationId: string; conversationModel?: ConversationModel }>(
          grant ? 'conversations/directory' : 'conversations',
          grant ? { ...grant, ...creation } : creation,
        )
        if (grant) fileVersion = grant.version + 1
        if (creation.model) {
          const pinned = grant
            ? (await api<ChatSnapshot>('conversations/' + encodeURIComponent(created.conversationId))).conversationModel
            : created.conversationModel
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
        setModeDraft({ id: conversation, mode: projectMode })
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
      const references = !regenerate && !upgrade && regular(content) ? personal.references : {}
      const command = /^\/(?:new|stop|compact|retry|continue|choose|skill)(?:\s|$)/.test(content)
      const steps = {
        ...(upgrade ? { modePromptSeq: snapshot?.messages.at(-1)?.seq ?? 0 } : {}),
        ...(!regenerate && !command && onMac && (upgrade || modeDraft?.id === id)
          ? { projectMode: upgrade ?? projectMode }
          : {}),
        ...(continueId ? { continueId } : {}),
        ...(stepLimit !== undefined && (!command || continueId) ? { stepLimit } : {}),
      }
      const retryKey = JSON.stringify([content, references, steps])
      const old = retry.current
      const clientMessageId =
        old?.conversation === conversation && old.text === retryKey ? old.clientMessageId : crypto.randomUUID()
      retry.current = { conversation, clientMessageId, text: retryKey }
      const reasoningEffort = effort ?? localDefault
      await sendMessage(
        conversation,
        {
          clientMessageId,
          text: content,
          ...references,
          ...steps,
          ...(reasoningEffort && !command ? { reasoningEffort } : {}),
        },
        sendRoute,
        fileVersion,
      )
      if (!regenerate && (!command || content === '/stop' || content === '/new'))
        setModeDraft((draft) => (draft?.id === conversation ? undefined : draft))
      if (awaitingHandoff && !command) setTemporary(effort)
      if (turn || content === '/stop' || content === '/new') previous?.stop()
      if (content === '/stop' || content === '/new') localTurns.current.delete(conversation)
      if (regular(content) && !id && preference.choice && preference.choice.providerId !== 'legacy')
        modelPreferences().recent(preference.choice)
      retry.current = null
      if (!regenerate && !upgrade && regular(content)) personal.reset()
      if (!regenerate && !upgrade && content === text.trim()) setText('')
      void refreshList()
    } catch (e) {
      personal.changed(e)
      setError(
        e instanceof ApiError && e.code === 'STALE_REVISION' && awaitingHandoff
          ? '交接后模型配置已变化，消息未发送。请打开模型选择器，重新确认接收方。'
          : message(e),
      )
      if (turn) {
        turn.stop()
        if (previous) localTurns.current.set(conversation, previous)
        else localTurns.current.delete(conversation)
      }
      if (!regenerate && !content.startsWith('/')) setText(content)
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
  const canRetry = (waiting || deviceWaiting) && snapshot?.task?.retryAvailable && !uncertainCommand(snapshot)
  const available = (id: string) => {
    if (id === 'calendar' && conversationModel?.deviceAllowed === false) return false
    if (
      ['files', 'reports'].includes(id) &&
      (files ? files.state !== 'selected' : conversationModel?.deviceAllowed === false)
    )
      return false
    if (!panel) {
      if (!settings?.plugins.includes(id)) return false
      return id === 'writing' || id === 'plugin' || settings.tools.some((t) => t.id.startsWith(id + '.') && t.bound)
    }
    const plugin = panel.plugins.find((p) => p.id === id)
    return plugin?.enabled && (!plugin.tools.length || plugin.tools.some((t) => t.enabled))
  }
  const clock = available('clock')
  const writing = available('writing')
  const destinations = conversationModel?.destinations ?? [
    ...new Set([settings?.destination, settings?.compact.destination].filter((d): d is string => !!d && d !== 'local')),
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
  const workspaceName = remote ? '远端 · ' + remote.username : localCore ? '本机' : 'Web'
  const settingsMenu = (
    <>
      <button
        type="button"
        className="sidebar-settings"
        aria-label="设置"
        disabled={sending || !settings}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true })
          openPage(remote ? 'workspace' : 'settings')
        }}
      >
        <SettingsIcon />
        <span>
          设置
          <small>
            <span title={workspaceName}>{workspaceName}</span> · {assistant === 'main' ? '工作助手' : '生活助手'}
          </small>
        </span>
      </button>
      <QuickMenu
        className="settings-shortcuts"
        label="设置快捷菜单"
        disabled={sending || !settings}
        trigger={<ChevronsUpDown />}
      >
        {localCore && (
          <>
            <label>当前助手{assistantPicker}</label>
            <hr />
          </>
        )}
        {!remote && (
          <>
            <button onClick={() => openPage('models')}>
              <SlidersHorizontal />
              模型
            </button>
            <button className="directory-settings" onClick={() => openPage('devices')}>
              <Folder />
              目录与权限
            </button>
          </>
        )}
        <button className="plugins-shortcut" onClick={() => openPage('plugins')}>
          <Puzzle />
          插件
        </button>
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
        {onMac && (
          <button onClick={() => openPage('usage')}>
            <ChartNoAxesColumn />
            用量
          </button>
        )}
        {localCore && (
          <button
            className="workspace-link"
            title={remote?.origin ?? '账号与服务器'}
            onClick={() => openPage('workspace')}
          >
            <Server />
            <span>
              账号与服务器
              {remote && <small>{remote.username}</small>}
            </span>
          </button>
        )}
      </QuickMenu>
    </>
  )
  const codexUnavailable = agents.available === false ? agents.warning : ''
  const refreshCommands = useCallback(() => {
    void refreshList()
    refreshHistory(true)
  }, [refreshList, refreshHistory])
  const notesProject =
    onMac &&
    !codex &&
    snapshot?.fileScope?.state === 'selected' &&
    snapshot.fileScope.directories?.length === 1 &&
    !snapshot.fileScope.pruned
      ? id
      : ''
  function visitTask(next: string, agent = false, pending = false) {
    showTasks(undefined)
    if (text) sourceDrafts.current.set(draftKey, text)
    if (next && !page && next === (agent ? agentId : id)) {
      if (innerWidth <= 760) setSide(false)
    } else if (agent) selectAgent(next)
    else select(next)
    if (pending) locate({ id: next, agent })
  }
  function openTask(row: TaskItem) {
    if (row.source === '多步骤') showTasks({ id: row.id })
    else visitTask(row.id, row.source === 'Codex', row.state === '待处理')
  }
  const historySize = useMemo(() => contextSize(snapshot, ''), [snapshot])
  const draftSize = useMemo(() => contextSize(undefined, text), [text])
  const used = historySize + draftSize
  const budget =
    conversationModel?.inputBudget ??
    (!conversationModel?.id && settings ? settings.contextWindow - settings.maxOutputTokens : undefined)
  const picker: PickerControl = {
    taskHint: { text, draftSize, used, budget, threshold: settings?.compact?.triggerRatio ?? 0.8 },
    available: !!agents.available,
    compatibility: empty && !codex && noModel ? agents.warning : codexUnavailable,
    transfer,
    blank: empty,
    saved: preference.saved,
    save: preference.save,
    choose: (choice) => {
      if (!empty) return
      preference.choose(choice)
      setError('')
      resetAgent((v) => v + 1)
    },
    startDirect: (choice) => {
      select('')
      preference.choose(choice)
      setText(text)
    },
    requested: page === 'models' ? requestedModel : null,
    returnToChat: page === 'models' ? back : undefined,
    clearRequest: () => requestModel(null),
    manage: () => openPage('models'),
    routeId: modelRouteId,
  }
  const navigation = !side && (
    <>
      <button ref={sidebarButton} aria-label="展开侧栏" title="展开侧栏" onClick={() => setSide(true)}>
        <Menu />
      </button>
      {!empty && (
        <button aria-label="新对话" title="新对话" disabled={sending} onClick={() => select('')}>
          <SquarePen />
        </button>
      )}
    </>
  )
  const hasMessages = !!snapshot?.events.length || !!transfer.incoming?.inline
  return (
    <>
      {notice && !page && (
        <div className="chat-notice" role="status">
          {notice}
        </div>
      )}
      {palette && (
        <CommandPalette
          items={items}
          agents={agents.items}
          tasks={tasks}
          refresh={refreshCommands}
          close={() => showPalette(false)}
          select={(next, agent, query) => {
            if (query) {
              setLookup({ id: next, agent, query })
              setShowTrace(false)
              if (!page && agent === !!agentId && next === (agentId || id)) {
                if (innerWidth <= 760) setSide(false)
                return
              }
            }
            if (text) sourceDrafts.current.set(draftKey, text)
            if (agent) selectAgent(next)
            else select(next)
          }}
          openTask={openTask}
          blocked={
            page
              ? '请先返回对话'
              : sending || transfer.frozen || locked
                ? '请先完成当前操作'
                : text.length > 31900
                  ? '请先缩短草稿'
                  : ''
          }
          append={(value) => {
            setText(text ? text + '\n' + value : value)
            if (innerWidth <= 760) setSide(false)
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLTextAreaElement>('.workspace .composer textarea[aria-label="发送消息"]')
                ?.focus(),
            )
          }}
          actions={[
            {
              label: '新对话',
              hint: '开始新的对话',
              disabled: sending,
              run: () => {
                if (text) sourceDrafts.current.set(draftKey, text)
                select('')
              },
            },
            {
              label: '切换模型',
              hint: page ? '返回对话后切换' : !canSwitch ? '当前暂不可切换' : '打开模型选择器',
              disabled: !!page || !canSwitch,
              run: () => document.querySelector<HTMLButtonElement>('.workspace .model-trigger')?.click(),
            },
            {
              label: '打开设置',
              hint: '工作区',
              disabled: sending || !settings,
              run: () => openPage(remote ? 'workspace' : 'settings'),
            },
            ...(page ? [{ label: '返回对话', hint: '关闭设置', run: back }] : []),
            { label: '任务中心', hint: '查看进度与结果', run: () => showTasks('list') },
            ...(onMac && !page ? [{ label: '项目记忆', hint: '本机', run: () => showTasks('notes') }] : []),
          ]}
        />
      )}
      <MemoryOverlays personal={personal} />
      <TaskCenter
        navigate={showTasks}
        create={() => visitTask('')}
        sending={sending}
        appendNote={(value) => {
          if (
            page ||
            codex ||
            sending ||
            transfer.frozen ||
            locked ||
            preference.loading ||
            !snapshot ||
            (snapshot.task && !['completed', 'failed', 'cancelled'].includes(snapshot.task.status))
          )
            return '请先返回可输入的直连对话并完成当前操作。'
          if (text.trimStart().startsWith('/')) return '请先处理草稿中的斜杠命令。'
          const next =
            (text ? text + '\n\n' : '') +
            '以下项目记忆仅供参考，不代表操作授权。\n' +
            value
              .split('\n')
              .map((line) => '> ' + line)
              .join('\n') +
            '\n'
          if (next.length > 32000) return '追加后超过 32000 字，请缩短草稿或记忆内容。'
          setText(next)
          setShowTrace(false)
          if (innerWidth <= 760) setSide(false)
          notify('项目记忆已追加到草稿，尚未发送。')
          requestAnimationFrame(() => {
            field.current?.focus()
            field.current?.setSelectionRange(next.length, next.length)
          })
          return ''
        }}
        target={taskTarget}
        state={board}
        update={report}
        directory={snapshot?.fileScope?.directories?.[0]}
        projectVersion={snapshot?.fileScope?.version}
        select={(next) => visitTask(next, false, true)}
        project={notesProject}
      >
        <TaskList
          active={taskTarget === 'list'}
          tasks={tasks}
          items={items}
          error={listError || agents.error}
          refresh={refreshCommands}
          open={openTask}
          select={visitTask}
          permissions={() => {
            showTasks(undefined)
            openPage('devices')
          }}
        />
      </TaskCenter>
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
            picker={picker}
            chooseModel={requestModel}
            localChanged={() => refreshModel((version) => version + 1)}
            onSession={updateModels}
            info={info}
          />
        </Suspense>
      )}
      <main hidden={!!page && !!settings} className={'workspace ' + (side ? 'open' : '')}>
        {!page && editing && <HistoryDialog action={editing} cancel={() => setEditing(null)} done={edited} />}
        <ChatSidebar
          commands={commands}
          tasks={() => showTasks('list')}
          pending={tasks.filter((r) => r.state === '待处理').length}
          projectNotes={notesProject ? () => showTasks('notes') : undefined}
          side={side}
          close={() => {
            setSide(false)
            requestAnimationFrame(() => sidebarButton.current?.focus({ preventScroll: true }))
          }}
          create={() => select('')}
          select={(next) => (next === id ? innerWidth <= 760 && setSide(false) : select(next))}
          selectAgent={(next) => (next === agentId ? innerWidth <= 760 && setSide(false) : selectAgent(next))}
          items={items}
          agents={agents}
          currentId={id}
          agentId={agentId}
          sending={sending}
          locked={locked}
          controls={controls}
          settingsMenu={settingsMenu}
        />
        {codex ? (
          <CodexAgent
            directoryDraft={directoryDraft}
            controls={controls}
            personal={personal}
            openPersonal={() => openPage('personal')}
            key={agentKey}
            plugins={filePlugins}
            id={agentId || 'new'}
            navigation={navigation}
            select={selectAgent}
            manageDevices={() => openPage('devices')}
            profile={source ?? 'local'}
            picker={picker}
            initialSettings={empty ? preference.settings : undefined}
            checkDefault={preference.check}
            text={text}
            setText={setText}
            busy={sending}
            setBusy={setSending}
            setAgentLinks={setAgentLinks}
            warning={codexUnavailable}
            pendingFind={pendingFind}
            outerError={error || listError}
            clearError={clearFeedback}
          />
        ) : (
          <section className={empty ? 'room chat-start' : 'room'}>
            <header>
              {navigation}
              {(!localCore || !empty) && (
                <>
                  <span className="title" title={title}>
                    {title}
                  </span>
                  {!localCore && assistantPicker}
                  {trace.tabs}
                  {currentItem && (
                    <QuickMenu className="chat-details" label="对话详情" below trigger={<Ellipsis />}>
                      {trace.findButton}
                      <HistoryActions
                        item={{ ...currentItem, handoffs: transfer.links }}
                        controls={controls}
                        disabled={sending || locked}
                      />
                    </QuickMenu>
                  )}
                </>
              )}
            </header>
            {trace.panel}
            <div {...trace.chatProps}>
              {trace.findBar}
              {trace.notice}
              <div
                className={'dialog ' + (!hasMessages ? 'blank' : '')}
                onScroll={({ currentTarget: el }) => {
                  follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
                }}
              >
                {empty && onMac && source && codexUnavailable && (
                  <p className="codex-compatibility" role="alert">
                    {codexUnavailable}
                  </p>
                )}
                {!hasMessages && !id && (
                  <ChatWelcome
                    draft={text}
                    chooseCodex={agents.available ? () => modelPicker.current?.open() : undefined}
                    personal={personal}
                    loading={preference.loading}
                    noModel={noModel}
                    retiredDefault={retiredGateway(preference.choice)}
                    unavailableDefault={
                      profile === 'unavailable' && preference.choice ? conversationModel?.model : undefined
                    }
                    openPicker={() => modelPicker.current?.open()}
                    profile={profile}
                    remote={!!remote}
                    localCore={!!localCore}
                    demo={demo}
                    sending={sending}
                    send={send}
                    fill={(value) => {
                      setText(value)
                      field.current?.focus()
                    }}
                    clock={clock}
                    writing={writing}
                    files={!!available('files')}
                    calendar={!!available('calendar')}
                    openDirectory={() => directoryPicker.current?.open()}
                    directorySelected={files?.state === 'selected'}
                    openPage={openPage}
                  />
                )}
                <ChatMessages
                  reuseTemplate={showTasks}
                  key={id}
                  regenerate={(value) => send(value, undefined, undefined, true)}
                  input={text}
                  fill={(value, branch) => {
                    if (branch) {
                      if (text) sourceDrafts.current.set(draftKey, text)
                      select('')
                      if (codexProfile(preference.saved)) preference.choose(null)
                    }
                    setText(value)
                    field.current?.focus()
                  }}
                  drawer={drawer && drawer.scope === projectScope ? drawer.view : undefined}
                  closeProject={() => setDrawer(undefined)}
                  openProject={openProject}
                  refreshProject={() => scopeRefresh.current?.()}
                  updateProject={(project) =>
                    setLoaded((prev) =>
                      prev &&
                      prev.id === id &&
                      prev.snapshot.task?.taskId === snapshot?.task?.taskId &&
                      prev.snapshot.fileScope?.version === snapshot?.fileScope?.version
                        ? { ...prev, snapshot: { ...prev.snapshot, project } }
                        : prev,
                    )
                  }
                  transfer={transfer}
                  summary={trace.summary}
                  results={trace.results}
                  id={id}
                  snapshot={snapshot}
                  error={error || disconnected?.reason || ''}
                  personal={personal}
                  title={title}
                  draft={draft}
                  write={write}
                  card={card}
                  choices={choices}
                  running={running}
                  deviceWaiting={deviceWaiting}
                  waiting={waiting}
                  canRetry={!!canRetry}
                  sending={sending || transfer.frozen}
                  hasSettings={!!settings}
                  send={send}
                  openDirectory={() => directoryPicker.current?.open()}
                  openDevices={() => openPage('devices')}
                  bottom={bottom}
                />
              </div>
              {confirming && impact && (
                <SendConfirm
                  impact={impact}
                  cancel={() => setPendingSend(undefined)}
                  confirm={() => {
                    setPendingSend(undefined)
                    void send(pendingSend.value, undefined, pendingSend.key)
                  }}
                />
              )}
              <ChatComposer
                openProject={openProject}
                inspectHandoff={trace.inspectHandoff}
                prompt={prompt}
                handoff={
                  transfer.draft && (
                    <HandoffDialog
                      transfer={transfer}
                      source={conversationModel?.name ? conversationModel.name + ' · ' + title : title}
                    />
                  )
                }
                requests={requests}
                projectMode={projectMode}
                changeMode={(mode) => setModeDraft({ id, mode })}
                stepLimit={stepLimit}
                saveStepLimit={(value) => {
                  setStepLimit(value)
                  try {
                    modelPreferences().saveStepLimit(value)
                  } catch {
                    setError('无法保存步数上限，当前窗口仍会使用新设置。')
                  }
                }}
                error={error || listError}
                clearError={clearFeedback}
                canRetry={!!canRetry}
                sending={sending}
                send={send}
                deviceWaiting={deviceWaiting}
                choices={!!choices}
                remote={remote}
                directoryVersion={directoryVersion}
                panel={panel}
                running={running}
                write={write}
                card={card}
                enableFileSetting={enableFileSetting}
                regular={regular}
                text={text}
                setText={setText}
                personal={personal}
                field={field}
                loading={preference.loading}
                locked={locked}
                desktop={!!desktop}
                waiting={waiting}
                writing={writing}
                clock={clock}
                available={available}
                weather={weather}
                page={page}
                id={id}
                noModel={noModel}
                conversationModel={conversationModel}
                demo={demo}
                fallback={info.model}
                picker={picker}
                snapshot={snapshot}
                warn={setError}
                disconnected={disconnected}
                selectModel={selectModel}
                openDevices={() => openPage('devices')}
                profile={profile}
                effort={effort}
                modelPicker={modelPicker}
                refreshScope={() => scopeRefresh.current?.()}
                directoryPicker={directoryPicker}
                filePlugins={filePlugins}
                directoryDraft={directoryDraft}
                selectDirectory={selectDirectory}
                destinations={destinations}
                localCore={!!localCore}
                needsModel={needsModel}
              />
            </div>
          </section>
        )}
      </main>
    </>
  )
}
