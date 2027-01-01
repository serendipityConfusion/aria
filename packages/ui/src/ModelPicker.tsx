import { recommend } from './chat/efficiency'
import { backdrop, composing } from './dialog'
import { ChevronDown, Eye, EyeOff, Search, SlidersHorizontal, X } from 'lucide-react'
import { type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  CodexModels,
  CodexProfile,
  CodexSettings,
  CodexSnapshot,
  ConversationModel,
  ConversationModelChange,
  ModelChoice,
  ModelPanel,
  ModelPrefs,
  ReasoningEffort,
  UsageLedger,
  TokenPrice,
} from '@aria/contracts'
import { api, message, localCore, remote, damagedWorkspace } from './api'
import { listDrafts, checkDraft } from './model-drafts'
import { localProblem, httpWarning, localChange, localSelection, isLocal } from './local-model'
import type { Transfer } from './handoff/useHandoff'
import { modelPreferences } from './chat/source'
import { codexProfile, refKey, savedModelName, retiredGateway, sameModel, switchAllowed } from './model-preferences'
import {
  serverBinding,
  directOptions,
  directEffortWarning,
  codexOptions,
  codexSettings,
  codexChoice,
  type Option,
} from './model-options'
import { ProviderMenu, ModelDetails, visibleModels } from './ProviderMenu'
import { ModelRows } from './ModelRows'
import { useAnchoredPicker } from './useAnchoredPicker'
import './picker.css'
import './provider-picker.css'

export type PickerControl = {
  taskHint?: {
    text: string
    draftSize: number
    used: number
    threshold: number
    budget?: number | undefined
  }
  available: boolean
  compatibility: string
  transfer: Transfer
  blank: boolean
  saved: ModelChoice | null
  save: (choice: ModelChoice | null) => void
  choose: (choice: ModelChoice | null) => void
  startDirect: (choice: ModelChoice | null) => void
  requested: string | null
  returnToChat: (() => void) | undefined
  clearRequest: () => void
  manage: () => void
  routeId: string | undefined
}
type Props = {
  ref?: Ref<{ open: () => void }>
  defaults?: boolean
  control: PickerControl
  fallback: string
  disabled: boolean
  active: boolean
  offline?: boolean
  direct?: {
    hasHistory: boolean
    blocked: boolean
    current: ConversationModel | undefined
    effort: ReasoningEffort | undefined
    change: (
      change: ConversationModelChange | undefined,
      effort: ReasoningEffort | undefined,
      target: Option,
    ) => Promise<void>
  }
  codex?: {
    profile: CodexProfile
    snapshot: CodexSnapshot | undefined
    settings: CodexSettings | undefined
    title: string
    account: () => void
    change: (settings: CodexSettings, recoverProfile?: CodexProfile) => Promise<void>
    hasAttachments: boolean
  }
}
export function ModelPicker({
  ref,
  defaults = false,
  control,
  direct,
  codex,
  fallback,
  disabled,
  active,
  offline,
}: Props) {
  const { saved, requested, clearRequest, routeId, available, blank } = control
  const returnToChat = defaults ? undefined : control.returnToChat
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const { dialog, trigger } = useAnchoredPicker(open, setOpen, search)
  useImperativeHandle(ref, () => ({ open: () => trigger.current?.click() }), [trigger])
  useLayoutEffect(() => {
    if (defaults && open) return () => trigger.current?.focus({ preventScroll: true })
  }, [defaults, open, trigger])
  const [source, setSource] = useState('all')
  const [query, setQuery] = useState('')
  const [hidden, showHidden] = useState(false)
  const [prefs, setPrefs] = useState(() => modelPreferences().prefs())
  const [panel, setPanel] = useState<ModelPanel>()
  const [prices, setPrices] = useState<Map<string, TokenPrice>>()
  const [directRows, setDirect] = useState<Option[]>([])
  const [catalogs, setCatalogs] = useState<Partial<Record<CodexProfile, Option[]>>>({})
  const [localIssue, setLocalIssue] = useState('')
  const [warning, setWarning] = useState('')
  const [candidate, setCandidate] = useState<string>()
  const [keepHistory, setKeepHistory] = useState(false)
  function pick(key: string | undefined) {
    setCandidate(key)
    setKeepHistory(false)
  }
  const [requestedId, setRequestedId] = useState<string>()
  const [effort, setEffort] = useState<{ value: string; defaultOnly: boolean }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = direct?.current
  const snapshot = codex?.snapshot
  const profile = codex?.profile
  const retired = !!snapshot?.settings?.gateway
  const currentId = current?.id ?? null
  const selectedDirect = directRows.find((r) => r.direct?.id === currentId)
  const selected = codex ? codexChoice(codex.profile, codex.settings) : selectedDirect
  const options = [...directRows, ...(catalogs.local ?? []), ...(catalogs.aria ?? [])]
  const boundRow = options.find(
    (row) =>
      saved &&
      (saved.providerId === 'legacy'
        ? row.binding === saved.binding
        : sameModel(saved, row) && row.binding === saved.binding),
  )
  const invalidEffort = boundRow?.direct
    ? directEffortWarning(boundRow, saved?.effort)
    : saved?.effort && !boundRow?.efforts.includes(saved.effort)
  const defaultRow = invalidEffort ? undefined : boundRow
  const rows = visibleModels(options, prefs, source, query, hidden)
  const hint = control.taskHint
  const suggestion =
    open && !defaults && hint?.text.trim() && !hidden && !query && prices
      ? recommend(rows, hint.text, hint.used, prices)
      : undefined
  const pending =
    candidate !== undefined
      ? rows.find((r) => refKey(r) === candidate)
      : requestedId !== undefined
        ? rows.find((r) => r.direct?.id === requestedId)
        : defaults
          ? rows.find((r) => r === defaultRow)
          : selected && rows.find((r) => sameModel(r, selected))
  const changed = !!pending && (!selected || !sameModel(selected, pending))
  const pinned = codex
    ? !!snapshot?.canResume || !!snapshot?.runId || snapshot?.fileScope?.state === 'selected'
    : !blank
  const cross = codex && pending && codex.profile !== codexProfile(pending)
  const recoverProfile =
    (snapshot?.status === 'failed' || (retired && snapshot?.status === 'idle')) &&
    snapshot.canRecover &&
    !snapshot.failureUncertain &&
    !control.transfer.frozen &&
    !control.transfer.incoming &&
    changed
      ? codexProfile(pending)
      : undefined
  const startDirect =
    retired &&
    snapshot?.status === 'idle' &&
    snapshot.canRecover &&
    !control.transfer.incoming &&
    !control.transfer.frozen &&
    !snapshot.failureUncertain &&
    snapshot.entries.every((e) => e.kind === 'notice') &&
    !!pending?.direct
  const blocked =
    pending &&
    !startDirect &&
    !recoverProfile &&
    ((cross && !blank) ||
      !pending.provider.capabilities.switchModelInSession ||
      !switchAllowed(selected ?? { providerId: 'assistant', model: '' }, pending, pinned))
  const awaiting = !!control.transfer.incoming?.awaitingMessage
  const eligible = !defaults && localCore && !damagedWorkspace && !remote && !!pending?.provider.capabilities.handoff
  const canTransfer =
    !startDirect && eligible && !awaiting && !blank && !!(codex ? snapshot?.entries.length : direct?.hasHistory)
  // A local model binding identifies one model. The provider owns the connection.
  // Resolve the assistant alias to the same ID as its concrete server entry.
  const provider = (row: { providerId: string } | undefined) =>
    row?.providerId === 'assistant' ? 'server:' + panel?.effective.main : row?.providerId
  const crossDirect = !!(
    canTransfer &&
    direct &&
    pending?.direct &&
    changed &&
    provider(selectedDirect) !== provider(pending)
  )
  const needsAttention = !!(
    direct?.blocked ||
    snapshot?.failureUncertain ||
    snapshot?.waiting ||
    snapshot?.approvals.length ||
    snapshot?.calendar ||
    snapshot?.devicePermission ||
    (snapshot &&
      !(awaiting
        ? snapshot.status === 'idle'
        : ['completed', 'running', 'failed'].includes(snapshot.status) || (retired && snapshot.status === 'idle')))
  )
  const offerSwitch = crossDirect && !active && !needsAttention && !control.transfer.frozen
  const switching = offerSwitch && keepHistory
  const retarget = awaiting && eligible && (retired || pending?.provider.engine === (codex ? 'codex' : 'direct'))
  const sameProvider = !!selected && !retired && provider(selected) === provider(pending)
  const quickRetarget = retarget && sameProvider
  const attached =
    (retarget || recoverProfile || canTransfer) && codex?.hasAttachments && selected?.providerId !== pending?.providerId
  const handoff = retarget || (canTransfer && (blocked || (crossDirect && !switching)))
  const blockedHandoff = needsAttention || !!attached || (awaiting && active)
  function selectionNotice() {
    if (defaults) return '双击设为新对话默认。当前对话保持原选择。'
    if (awaiting && !retarget)
      return codex ? '首条消息发送前，请选择支持交接的 Codex 模型。' : '首条消息发送前，请选择支持交接的 API 直连模型。'
    if (handoff) {
      if (attached) return '请先移除图片和已选技能，再切换提供方。'
      if (snapshot?.failureUncertain || snapshot?.status === 'interrupted')
        return '任务中断或执行结果未确认。请核对原任务，暂时无法交接。'
      if (blockedHandoff) return '请先处理审批、写入或未完成的任务。'
      if (retarget && !quickRetarget) return '更换提供方前，请先预览并确认要发送的摘要。'
      if (retarget) return '双击直接更换接收方，保留已选摘要和当前草稿。也可先预览再确认。'
      if (offerSwitch) return '交接会沿用目录授权，仅附带确认的摘要。要保留完整历史，请选「原地切换」。'
      return '在当前对话继续。沿用目录授权，仅附带确认的摘要。'
    }
    if (retired && recoverProfile && snapshot?.fileScope?.state === 'selected')
      return '请先在对话中解除目录授权，再选择 Codex 模型。'
    if (control.transfer.departed) return '原对话只读。请选择可交接的接收方。'
    if (active) return '请先完成或停止当前任务，再切换模型。'
    if (blocked && snapshot?.fileScope?.state === 'selected' && !snapshot.entries.length && !snapshot.canResume)
      return '目录授权已绑定当前服务。请先在目录选择器中点「不读取文件」，再切换提供方。'
    if (blocked) return '当前会话已绑定，无法原地切换到这个接收方。'
    if (attached || (cross && codex.hasAttachments)) return '请先移除图片和已选技能，再切换提供方。'
    return ''
  }
  const reason = selectionNotice()
  // A locked conversation cannot change recipients, but a concrete model
  // can still be saved with its own effort for future conversations.
  function effortScope() {
    if (defaults) return pending?.providerId === 'assistant' ? 'locked' : 'default'
    if (pending?.direct && remote) return 'locked'
    if (handoff) return 'handoff'
    if (!reason) return 'chat'
    if (pending?.efforts.length && pending.providerId !== 'assistant') return 'default'
    return 'locked'
  }
  const scope = effortScope()
  const defaultOnly = scope === 'default'
  const savedEffort = pending === defaultRow ? saved?.effort : undefined
  const currentEffort = changed ? undefined : (direct?.effort ?? codex?.settings?.effort)
  const initialEffort = (defaultOnly ? savedEffort : currentEffort) ?? ''
  // A task can finish with the picker open. Do not carry a draft default into a live chat.
  const pendingEffort = effort?.defaultOnly === defaultOnly ? effort.value : initialEffort
  function browse(id?: string) {
    setSource('all')
    setQuery('')
    setError('')
    setWarning('')
    setPrefs(modelPreferences().prefs())
    setRequestedId(id)
    pick(undefined)
    setEffort(undefined)
    showHidden(id !== undefined)
    setOpen(true)
  }
  useEffect(() => {
    if (!defaults && requested) {
      browse(requested)
      clearRequest()
    }
    if (defaults && disabled) setOpen(false)
  }, [defaults, requested, disabled, clearRequest])
  useEffect(() => {
    if (!open) {
      // Release references to decrypted local drafts as soon as the picker closes.
      setDirect([])
      setPrices(undefined)
      setCatalogs({})
      setPanel(undefined)
      return
    }
    let disposed = false
    setLocalIssue('')
    if (!defaults && localCore && !remote && !damagedWorkspace) {
      void api<UsageLedger['prices']>('usage/prices', {})
        .then((rates) => {
          if (!disposed) setPrices(new Map(rates.map(({ binding, price }) => [binding, price])))
        })
        .catch(() => {
          if (!disposed) setPrices(new Map())
        })
    } else setPrices(new Map())
    Promise.all([api<ModelPanel>('models'), remote ? [] : listDrafts().catch(() => null)])
      .then(([data, drafts]) => {
        if (disposed) return
        if (data.profiles.some((p) => p.conversationCount === undefined)) throw Error('请重启新版服务以支持会话模型。')
        const original = drafts?.find((item) => 'local:' + item.localId === saved?.providerId)
        setLocalIssue(
          !drafts
            ? '暂时无法读取本机配置，请重试。'
            : !data.localModels
              ? '当前工作区不支持本机直连。'
              : original
                ? localProblem(original.profile) || '该入口已不再提供原模型。'
                : '未找到原本机入口，请检查模型设置。',
        )
        setDirect(directOptions(data, drafts ?? []))
        setPanel(data)
      })
      .catch((e) => {
        if (!disposed) setError(message(e))
      })
    if (available)
      for (const p of ['local', 'aria'] as const) {
        const body = p === profile && snapshot && !retired ? { id: snapshot.id } : { profile: p }
        api<CodexModels>('agent/models', body)
          .then((data) => {
            if (!disposed) setCatalogs((old) => ({ ...old, [p]: codexOptions(p, data) }))
          })
          .catch((e) => {
            if (!disposed) {
              setWarning('Codex 列表暂不可用。' + message(e))
              setCatalogs((old) => ({ ...old, [p]: [] }))
            }
          })
      }
    return () => {
      disposed = true
    }
  }, [open, defaults, available, profile, snapshot?.id, retired, saved?.providerId])
  useLayoutEffect(() => {
    if (effort !== undefined && codex)
      dialog.current?.querySelector('#codex-effort-hint')?.scrollIntoView({ block: 'nearest' })
  }, [effort, codex])
  useLayoutEffect(() => {
    const container = list.current
    if (!container) return
    if (!candidate) container.scrollTop = 0
    if (query && !candidate) return
    const reveal = () => container.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
    reveal()
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [open, query, panel, catalogs, candidate, source])
  function edit(next: ModelPrefs) {
    try {
      modelPreferences().update(next)
      setPrefs(next)
      setError('')
    } catch {
      setError('无法保存模型偏好，请检查本机存储权限。')
    }
  }
  function choose(row: Option) {
    if (!pending || !sameModel(pending, row)) {
      pick(refKey(row))
      setEffort(undefined)
    }
    setError('')
  }
  function filterBy(next: string) {
    setSource(next)
    setQuery('')
    setRequestedId(undefined)
    setEffort(undefined)
    setError('')
    const matches = visibleModels(options, prefs, next, '', hidden)
    const current = defaults
      ? matches.find((row) => row === defaultRow)
      : selected && matches.find((row) => sameModel(row, selected))
    const first = current || matches[0]
    pick(first && next !== 'all' ? refKey(first) : undefined)
    if (!matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true })
  }
  function transferChoice(row: Option): ModelChoice {
    const { providerId, model, binding } = row
    return { providerId, model, ...(binding && { binding }), ...(pendingEffort && { effort: pendingEffort }) }
  }
  function preview(row: Option) {
    const issue = directEffortWarning(row, pendingEffort)
    if (issue) return setError(issue)
    setOpen(false)
    returnToChat?.()
    void control.transfer.preview(transferChoice(row))
  }
  function activate(row: Option) {
    if (busy || disabled || pending !== row || (handoff && blockedHandoff)) return
    if (defaults) return void apply(row, 'default')
    // Cross-provider in-place switching needs an explicit confirmation even on double-click.
    if (offerSwitch) {
      setKeepHistory(true)
      setError('')
      return
    }
    if (handoff && !quickRetarget) return preview(row)
    // Recovery and workspaces without handoff still have a review button.
    if (!blank && !sameProvider && changed) {
      dialog.current?.querySelector<HTMLButtonElement>('.apply-model:enabled')?.focus()
      return
    }
    if (!showApply && !reason) return setOpen(false)
    void apply(row, 'double')
  }
  async function apply(target: Option, mode: 'repair' | 'default' | 'double' | 'switch' = 'switch') {
    const asDefault = mode === 'default' || mode === 'repair'
    const quick = mode === 'double' && quickRetarget
    if (busy || disabled || (!asDefault && reason && !quick)) return
    setBusy(true)
    setError('')
    const isPending = pending && sameModel(pending, target)
    const preset = mode === 'repair' ? recoveryEffort(target) : isPending ? pendingEffort : ''
    const { providerId, model, binding } = target
    const choice: ModelChoice | null =
      providerId === 'assistant'
        ? null
        : { providerId, model, ...(binding && { binding }), ...(preset && { effort: preset }) }
    try {
      const d = target.direct
      const issue = directEffortWarning(target, preset)
      if (issue) throw Error(issue)
      const draft = d?.draft && localSelection(d.draft, d.id)
      if (d?.draft && !draft) throw Error('本机模型不可用，请重新选择。')
      if (draft) await checkDraft(draft)
      if (d && choice && !binding) throw Error('服务端缺少模型绑定，请更新服务。')
      if (mode === 'repair' && d && !draft) {
        const latest = await api<ModelPanel>('models')
        if (!latest.profiles.some((p) => p.id === d.id && p.model === model && serverBinding(p) === binding))
          throw Error('服务端配置已变化，请重新打开模型选择器核对。')
      }
      if (asDefault) control.save(choice)
      else if (startDirect) control.startDirect(choice)
      else if (quick && retarget) await control.transfer.retarget(transferChoice(target))
      else if (d && direct) {
        if (!panel || !routeId) return
        const change = changed
          ? {
              ...(draft ? localChange(draft) : { id: d.id }),
              confirm: true as const,
              revision: panel.revision,
              modelRouteId: routeId,
            }
          : undefined
        await direct.change(
          change,
          target.reasoning?.levels.find((e) => e === preset),
          target,
        )
      } else if (codex && (recoverProfile || codexProfile(target) === codex.profile))
        await codex.change(codexSettings(target, preset, codex.settings), recoverProfile)
      else if (blank) control.choose(choice)
      else throw Error('请新建对话后切换提供方。')
      if (!asDefault && changed) modelPreferences().recent(target)
      setOpen(false)
      if (!asDefault && !startDirect) returnToChat?.()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const label = codex ? fallback : current?.profile === 'demo' ? '本地演示' : (current?.model ?? fallback) || '选择模型'
  const main = pending?.direct?.profile
  const compact =
    pending?.direct?.id === null ? panel?.profiles.find((p) => p.id === panel.effective.compact) : undefined
  const loading = (!panel && !error) || (available && (!catalogs.local || !catalogs.aria))
  const savedProfile = codexProfile(saved)
  const matching = saved && !retiredGateway(saved) && options.find((row) => sameModel(row, saved))
  const broken = !!saved && !defaultRow && !loading
  function unavailableReason() {
    if (retiredGateway(saved)) return '原 Codex 网关已停用。'
    if (saved?.providerId === 'unavailable') return '无法识别已保存的默认配置。'
    if (boundRow) return '原推理强度已不受支持，请重新选择或使用配置默认值。'
    if (matching) return '连接配置已变更，请核对地址。'
    if (savedProfile) {
      if (!available) return '当前无法使用 Codex CLI。'
      return catalogs[savedProfile]?.length ? '当前配置的模型列表中没有原模型。' : '暂时无法读取 Codex 模型列表。'
    }
    if (!panel) return '暂时无法核对提供方。'
    if (saved?.providerId === 'legacy') return '旧配置的绑定已失效。'
    return isLocal(saved?.binding) ? localIssue : '未找到原服务端模型。'
  }
  // Only propose the exact provider and model. A different recipient requires a manual selection.
  function recoveryEffort(row: Option) {
    if (pending === row && effort?.defaultOnly === defaultOnly)
      return row.efforts.includes(pendingEffort) ? pendingEffort : ''
    return saved?.effort && sameModel(row, saved) && row.efforts.includes(saved.effort) ? saved.effort : ''
  }
  const replacement = broken && (candidate ? pending : matching)
  const repair = replacement && replacement.providerId !== 'assistant' ? replacement : undefined
  const empty =
    localCore &&
    !remote &&
    !loading &&
    !error &&
    !warning &&
    !saved &&
    !options.length &&
    !defaults &&
    !returnToChat &&
    !codex &&
    !control.compatibility &&
    !reason
  useLayoutEffect(() => {
    if (open && empty) dialog.current?.querySelector<HTMLButtonElement>('.picker-empty .primary')?.focus()
  }, [dialog, open, empty])
  const showApply = pending && (changed || pendingEffort !== initialEffort)
  return (
    <>
      {defaults ? (
        <button
          ref={trigger}
          className="new-chat-setting"
          type="button"
          aria-label="设置新对话默认模型"
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => browse()}
        >
          <SlidersHorizontal />
          新对话默认模型
          <span>{[fallback, saved?.effort].filter(Boolean).join(' · ')}</span>
        </button>
      ) : returnToChat ? null : (
        <button
          ref={trigger}
          data-unconfigured={
            (!codex &&
              !offline &&
              current?.profile !== 'demo' &&
              (!current?.model || current.profile === 'unavailable')) ||
            undefined
          }
          className={'model-trigger ' + (codex ? 'agent-options' : 'status ') + (offline ? 'offline' : '')}
          aria-label="选择会话模型"
          title={
            codex?.title ??
            (current?.model ? (current.id ? current.name : '跟随助手默认') + ' · ' + current.destination : label)
          }
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => browse()}
        >
          <span>
            {offline
              ? '正在重连'
              : (isLocal(current?.id) ? '本机 · ' : remote ? '远端 · ' : '') +
                [label, direct?.effort].filter(Boolean).join(' · ')}
          </span>
          <ChevronDown />
        </button>
      )}
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className={'model-picker provider-picker' + (returnToChat ? ' management-picker' : '')}
            aria-label={defaults ? '设置新对话默认模型' : '选择会话模型'}
            onClick={(e) => {
              if (!busy && backdrop(e)) setOpen(false)
            }}
            onKeyDown={(e) => {
              if (composing(e.nativeEvent) || busy) return
              if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
                const row = rows[Number(e.key) - 1]
                if (row) {
                  e.preventDefault()
                  choose(row)
                }
                return
              }
              if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
              const buttons = Array.from(
                list.current?.querySelectorAll<HTMLButtonElement>('button[data-model]:enabled') ?? [],
              )
              const index = buttons.indexOf(e.target as HTMLButtonElement)
              if (e.target !== search.current && index < 0) return
              if (e.key === 'Enter') {
                if (index < 0 && query) {
                  e.preventDefault()
                  buttons[0]?.click()
                }
                return
              }
              e.preventDefault()
              const next = index + (e.key === 'ArrowDown' ? 1 : -1)
              if (next < 0) search.current?.focus()
              else buttons[next]?.focus()
            }}
            onCancel={(e) => {
              e.preventDefault()
              if (!busy) setOpen(false)
            }}
          >
            {empty ? (
              <div className="picker-empty">
                <button aria-label="关闭模型选择" onClick={() => setOpen(false)}>
                  <X />
                </button>
                <strong>还没有连接模型</strong>
                <p>添加本机模型，或登录自托管服务器。</p>
                <button
                  className="primary"
                  onClick={() => {
                    setOpen(false)
                    control.manage()
                  }}
                >
                  连接模型
                </button>
              </div>
            ) : (
              <>
                <div className="picker-body">
                  <ProviderMenu options={options} source={source} change={filterBy} busy={busy} />
                  <section className="model-browser">
                    <div className="picker-heading">
                      <Search />
                      <input
                        ref={search}
                        readOnly={busy}
                        aria-label="搜索模型"
                        placeholder="搜索模型、提供方或协议…"
                        autoComplete="off"
                        value={query}
                        onChange={(e) => {
                          setQuery(e.target.value)
                          pick(undefined)
                          setRequestedId(undefined)
                          setEffort(undefined)
                        }}
                      />
                      <button
                        disabled={busy}
                        onClick={() => showHidden(!hidden)}
                        aria-label={hidden ? '收起隐藏' : '显示隐藏'}
                        title={hidden ? '收起隐藏' : '显示隐藏'}
                      >
                        {hidden ? <Eye /> : <EyeOff />}
                      </button>
                      <button aria-label="关闭模型选择" disabled={busy} onClick={() => setOpen(false)}>
                        <X />
                      </button>
                    </div>
                    {saved && (
                      <div className="picker-preference" data-broken={broken || undefined}>
                        {broken ? (
                          <>
                            <div className="default-problem" role="status">
                              <strong>默认模型不可用 · {savedModelName(saved)}</strong>
                              <span>{unavailableReason()}</span>
                              {repair ? (
                                <span>
                                  绑定到 {repair.providerName} · {repair.label} ·{' '}
                                  {repair.provider.baseUrl || repair.protocol.detail}
                                  {repair.efforts.length > 0 && ' · 强度 ' + (recoveryEffort(repair) || '跟随配置')}
                                </span>
                              ) : (
                                options.length > 0 && <span>请选择一个可用模型重新绑定。</span>
                              )}
                            </div>
                            {repair && (
                              <button
                                className="repair-default"
                                disabled={busy || disabled}
                                onClick={() => void apply(repair, 'repair')}
                              >
                                重新绑定
                              </button>
                            )}
                          </>
                        ) : (
                          <p>
                            新对话默认 ·{' '}
                            {defaultRow
                              ? [defaultRow.label, saved.effort, defaultRow.providerName].filter(Boolean).join(' · ')
                              : '正在核对…'}
                          </p>
                        )}
                        <button
                          disabled={busy}
                          onClick={() => {
                            try {
                              control.save(null)
                              setOpen(false)
                            } catch (e) {
                              setError(message(e))
                            }
                          }}
                        >
                          清除默认模型
                        </button>
                      </div>
                    )}
                    <div ref={list} className="picker-list" role="group" aria-label="可用模型">
                      {suggestion && (
                        <button className="model-suggestion" disabled={busy} onClick={() => choose(suggestion.row)}>
                          <strong>
                            推荐 · {suggestion.row.model} · {suggestion.row.providerName}
                          </strong>
                          <small>{suggestion.reason}</small>
                        </button>
                      )}
                      <ModelRows
                        rows={rows}
                        source={source}
                        pending={pending}
                        defaultRow={defaultRow}
                        busy={busy}
                        prefs={prefs}
                        edit={edit}
                        choose={choose}
                        activate={activate}
                        saveDefault={(row) => void apply(row, 'default')}
                      />
                      {loading ? (
                        <p role="status">正在获取可用模型…</p>
                      ) : (
                        !rows.length && (
                          <p>
                            {query
                              ? '没有匹配的模型'
                              : source === 'favorites'
                                ? '暂无可见收藏，点击模型旁的星标即可收藏。'
                                : source === 'recent'
                                  ? '暂无最近使用的模型'
                                  : options.length
                                    ? '模型已隐藏，请选择「显示隐藏」。'
                                    : '尚无可用模型，请添加提供方。'}
                          </p>
                        )
                      )}
                    </div>
                  </section>
                  <div className="model-info">
                    <ModelDetails
                      key={pending && 'details:' + refKey(pending)}
                      row={pending}
                      value={pendingEffort}
                      change={(value) => setEffort({ value, defaultOnly })}
                      disabled={busy}
                      scope={scope}
                    />
                    <div className="picker-notices" key={pending && refKey(pending)}>
                      {error && <p role="alert">{error}</p>}
                      {control.compatibility && (!available || pending?.provider.engine === 'codex' || !pending) && (
                        <p>{control.compatibility}</p>
                      )}
                      {warning && <p>{warning}</p>}
                      {pending?.providerId === 'codex:local' && (
                        <p>沿用本机 Codex 配置 · {pending.protocol.detail}。与终端共用账号和设置。</p>
                      )}
                      {pending?.providerId === 'codex:aria' && (
                        <p>使用 Aria 单独保存的 Codex 账号和设置 · {pending.protocol.detail}。</p>
                      )}
                      {reason ? (
                        <p>{reason}</p>
                      ) : (
                        pending && (
                          <div className="picker-review">
                            {changed && main && (
                              <div className="picker-impact">
                                {switching && (
                                  <p>
                                    <strong>原地切换会保留历史和会话目录授权。</strong>
                                    新提供方可能收到已读取的文件内容。
                                  </p>
                                )}
                                <p>
                                  后续对话和上下文压缩将使用 <strong>{pending.model || main.model}</strong>
                                  {compact && compact !== main ? ' 和 ' + compact.model : ''}，可能包含已有消息和摘要。
                                </p>
                                {main.baseUrl !== 'local' && (
                                  <p>
                                    {main.baseUrl}
                                    {main.proxy ? ' · 代理 ' + main.proxy : ''}
                                  </p>
                                )}
                                {compact && compact !== main && (
                                  <p>
                                    压缩入口 · {compact.baseUrl}
                                    {compact.proxy ? ' · 代理 ' + compact.proxy : ''}
                                  </p>
                                )}
                                {pending.direct?.draft ? (
                                  <p>
                                    {localCore ? '对话和任务保存在本机。' : 'Aria 服务端仍负责对话和任务处理。'}
                                    密钥只发给模型服务。已授权目录的读取结果可能发给该模型，日历不可用。
                                  </p>
                                ) : (
                                  !!pending.direct?.id &&
                                  !remote && <p>接收方与助手默认配置不同时，文件按会话目录授权，日历不可用。</p>
                                )}
                                {httpWarning(main.baseUrl) && (
                                  <p className="http-warning">{httpWarning(main.baseUrl)}</p>
                                )}
                              </div>
                            )}
                            {startDirect && <p>原对话没有消息。新建直连对话并保留草稿，项目和目录授权不会转移。</p>}
                            {recoverProfile && (
                              <p>
                                {retired
                                  ? '改用所选 Codex 配置，在独立工作目录继续。原项目和目录授权不会转移。'
                                  : '切换后保留当前对话和目录授权，可编辑原消息重试。'}
                              </p>
                            )}
                          </div>
                        )
                      )}
                    </div>
                  </div>
                </div>
                <div className="picker-actions">
                  {defaults || returnToChat ? (
                    <button disabled={busy} onClick={() => setOpen(false)}>
                      取消
                    </button>
                  ) : (
                    <button
                      disabled={busy}
                      onClick={() => {
                        setOpen(false)
                        control.manage()
                      }}
                    >
                      <SlidersHorizontal />
                      {remote ? '账号与服务器' : '模型设置'}
                    </button>
                  )}
                  {codex && available && !retired && (
                    <button
                      className="provider-account"
                      disabled={busy || active}
                      onClick={() => {
                        setOpen(false)
                        returnToChat?.()
                        codex.account()
                      }}
                    >
                      账号
                    </button>
                  )}
                  {offerSwitch && (
                    <button
                      disabled={busy || disabled}
                      onClick={() => {
                        setKeepHistory(!switching)
                        setError('')
                      }}
                    >
                      {switching ? '改为交接' : '原地切换'}
                    </button>
                  )}
                  {handoff && pending ? (
                    <button
                      className="apply-model"
                      disabled={busy || disabled || blockedHandoff}
                      onClick={() => preview(pending)}
                    >
                      {retarget ? '更换接收方' : '交接对话'}
                    </button>
                  ) : pending && (defaults || defaultOnly) ? (
                    <button
                      className="apply-model"
                      disabled={
                        busy ||
                        disabled ||
                        (pending.providerId === 'assistant'
                          ? !saved
                          : pending === defaultRow && initialEffort === pendingEffort)
                      }
                      onClick={() => void apply(pending, 'default')}
                    >
                      {busy ? '正在保存…' : pending.providerId === 'assistant' ? '跟随助手默认' : '设为新对话默认'}
                    </button>
                  ) : pending && showApply && !reason ? (
                    <button
                      className="apply-model"
                      disabled={busy || disabled || (!!main && !routeId)}
                      onClick={() => void apply(pending)}
                    >
                      {busy
                        ? '正在切换…'
                        : startDirect
                          ? '新建直连对话'
                          : blank
                            ? '选用模型'
                            : switching
                              ? '确认原地切换'
                              : '确认切换'}
                    </button>
                  ) : (
                    <span>{busy ? '正在处理…' : defaults ? '请选择默认模型' : '仅当前对话生效'}</span>
                  )}
                </div>
              </>
            )}
          </dialog>,
          document.body,
        )}
    </>
  )
}
