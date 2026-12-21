import { Check, ChevronDown, Eye, EyeOff, Search, SlidersHorizontal, Star, X, ArrowUpToLine } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
} from '@aria/contracts'
import { codexRequestEffort, effortsFor } from '@aria/contracts/reasoning'
import { api, message, localCore, remote } from './api'
import { listDrafts, checkDraft } from './model-drafts'
import { httpWarning, localChange, localSelection, isLocal } from './local-model'
import { modelPreferences } from './chat/source'
import { codexProfile, rankModels, refKey, sameModel, switchAllowed } from './model-preferences'
import { directOptions, codexOptions, codexSettings, codexChoice, type Option } from './model-options'
import { effortHint } from './CodexResources'
import { EffortSelect } from './EffortSelect'
import { useAnchoredPicker } from './useAnchoredPicker'
import './picker.css'
import './provider-picker.css'

export type PickerControl = {
  available: boolean
  blank: boolean
  saved: ModelChoice | null
  save: (choice: ModelChoice | null) => void
  choose: (choice: ModelChoice | null) => void
  requested: { id: string | undefined } | null
  clearRequest: () => void
  manage: () => void
  routeId: string | undefined
}
type Props = {
  control: PickerControl
  fallback: string
  disabled: boolean
  active: boolean
  offline?: boolean
  direct?: {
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
    change: (settings: CodexSettings) => Promise<void>
    hasAttachments: boolean
  }
}
export function ModelPicker({ control, direct, codex, fallback, disabled, active, offline }: Props) {
  const { saved, requested, clearRequest, routeId, available, blank } = control
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const { dialog, trigger } = useAnchoredPicker(open, search)
  const [query, setQuery] = useState('')
  const [hidden, showHidden] = useState(false)
  const [prefs, setPrefs] = useState(() => modelPreferences().prefs())
  const [panel, setPanel] = useState<ModelPanel>()
  const [directRows, setDirect] = useState<Option[]>([])
  const [catalogs, setCatalogs] = useState<Partial<Record<CodexProfile, Option[]>>>({})
  const [warning, setWarning] = useState('')
  const [candidate, pick] = useState<string>()
  const [requestedId, setRequestedId] = useState<string>()
  const [effort, setEffort] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = direct?.current
  const snapshot = codex?.snapshot
  const profile = codex?.profile
  const currentId = current?.id ?? null
  const selected = codex
    ? codexChoice(codex.profile, codex.settings)
    : directRows.find((r) => r.direct?.id === currentId)
  const options = [...directRows, ...(catalogs.local ?? []), ...(catalogs.aria ?? [])]
  const pending =
    candidate !== undefined
      ? options.find((r) => refKey(r) === candidate)
      : requestedId !== undefined
        ? directRows.find((r) => r.direct?.id === requestedId)
        : selected && options.find((r) => sameModel(r, selected))
  const changed = !!pending && (!selected || !sameModel(selected, pending))
  const initialEffort = changed ? '' : (direct?.effort ?? codex?.settings?.effort ?? '')
  const pendingEffort = effort ?? initialEffort
  const pinned = codex
    ? !!snapshot?.canResume || !!snapshot?.runId || snapshot?.fileScope?.state === 'selected'
    : !blank
  const cross = codex && pending && codex.profile !== codexProfile(pending)
  const blocked =
    pending &&
    ((cross && !blank) ||
      !pending.provider.capabilities.switchModelInSession ||
      !switchAllowed(selected ?? { providerId: 'assistant', model: '' }, pending, pinned))
  const reason = active
    ? '请先完成或停止当前任务，再切换模型。'
    : blocked
      ? '当前会话已绑定。跨引擎、配置或网关切换需要交接，暂未开放。可为新对话设置默认模型。'
      : cross && codex.hasAttachments
        ? '请先移除图片和已选技能，再切换提供方。'
        : ''
  function browse(id?: string) {
    setQuery('')
    setError('')
    setWarning('')
    setPrefs(modelPreferences().prefs())
    setRequestedId(id)
    pick(undefined)
    setEffort(undefined)
    showHidden(false)
    setOpen(true)
  }
  useEffect(() => {
    if (requested && !disabled) {
      browse(requested.id)
      clearRequest()
    }
  }, [requested, disabled, clearRequest])
  useEffect(() => {
    if (!open) {
      // Release references to decrypted local drafts as soon as the picker closes.
      setDirect([])
      setCatalogs({})
      setPanel(undefined)
      return
    }
    let disposed = false
    Promise.all([api<ModelPanel>('models'), remote ? [] : listDrafts().catch(() => [])])
      .then(([data, drafts]) => {
        if (disposed) return
        if (data.profiles.some((p) => p.conversationCount === undefined)) throw Error('请重启新版服务以支持会话模型。')
        setDirect(directOptions(data, drafts))
        setPanel(data)
      })
      .catch((e) => {
        if (!disposed) setError(message(e))
      })
    if (available)
      for (const p of ['local', 'aria'] as const) {
        const body = p === profile && snapshot ? { id: snapshot.id } : { profile: p }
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
  }, [open, available, profile, snapshot?.id])
  useLayoutEffect(() => {
    if (effort !== undefined && codex)
      dialog.current?.querySelector('#codex-effort-hint')?.scrollIntoView({ block: 'nearest' })
  }, [effort, codex])
  const rows = rankModels(options, prefs, query, hidden)
  useLayoutEffect(() => {
    if (!list.current) return
    list.current.scrollTop = 0
    if (!query) list.current.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [query, panel, catalogs, candidate])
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
    pick(refKey(row))
    setEffort(undefined)
    setError('')
  }
  async function apply(target: Option, asDefault = false) {
    if (busy || disabled || (!asDefault && reason)) return
    setBusy(true)
    setError('')
    const isPending = pending && sameModel(pending, target)
    const preset = isPending ? pendingEffort : ''
    const { providerId, model, binding } = target
    const choice: ModelChoice | null =
      providerId === 'assistant'
        ? null
        : { providerId, model, ...(binding && { binding }), ...(preset && { effort: preset }) }
    try {
      const d = target.direct
      const draft = d?.draft && localSelection(d.draft, d.id)
      if (d?.draft && !draft) throw Error('本机模型不可用，请重新选择。')
      if (draft) await checkDraft(draft)
      if (d && choice && !binding) throw Error('服务端缺少模型绑定，请更新服务。')
      if (asDefault) control.save(choice)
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
          effortsFor(d.profile.format).find((e) => e === preset),
          target,
        )
      } else if (codex && codexProfile(target) === codex.profile)
        await codex.change(codexSettings(target, preset, codex.settings))
      else if (blank) control.choose(choice)
      else throw Error('请新建对话后切换提供方。')
      if (!asDefault && changed) modelPreferences().recent(target)
      setOpen(false)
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
  const showApply = pending && (changed || pendingEffort !== initialEffort)
  const isDefault = (row: Option) =>
    saved &&
    (saved.providerId === 'legacy'
      ? row.binding === saved.binding
      : sameModel(saved, row) && row.binding === saved.binding)
  const defaultRow = options.find(isDefault)
  return (
    <>
      <button
        ref={trigger}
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
        <span>{offline ? '正在重连' : (isLocal(current?.id) ? '本机 · ' : remote ? '远端 · ' : '') + label}</span>
        <ChevronDown />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="model-picker provider-picker"
            aria-label="选择会话模型"
            onClick={(e) => {
              if (e.target !== dialog.current || busy) return
              const box = e.currentTarget.getBoundingClientRect()
              if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
                setOpen(false)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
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
            <div className="picker-heading">
              <Search />
              <input
                ref={search}
                readOnly={busy}
                aria-label="搜索模型"
                placeholder="搜索模型或提供方…"
                autoComplete="off"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  pick(undefined)
                  setRequestedId(undefined)
                  setEffort(undefined)
                }}
              />
              <button disabled={busy} onClick={() => showHidden(!hidden)}>
                {hidden ? '收起隐藏' : '显示隐藏'}
              </button>
              <button aria-label="关闭模型选择" disabled={busy} onClick={() => setOpen(false)}>
                <X />
              </button>
            </div>
            {saved && (
              <div className="picker-preference">
                <p>
                  新对话默认 ·{' '}
                  {defaultRow
                    ? defaultRow.label + ' · ' + defaultRow.providerName
                    : loading
                      ? '正在核对…'
                      : '默认模型不可用'}
                </p>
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
              {rows.map((row, index) => {
                const { model, providerId } = row
                const favorite = prefs.favorites.some((f) => sameModel(f, row))
                const hiddenNames = prefs.hidden[providerId] ?? []
                const isHidden = hiddenNames.includes(model)
                const activeRow = pending && sameModel(pending, row)
                const group = (o: Option) =>
                  prefs.favorites.some((f) => sameModel(f, o))
                    ? '收藏'
                    : prefs.recent.some((f) => sameModel(f, o))
                      ? '最近使用'
                      : o.providerName
                const setDefault = isDefault(row)
                const star = favorite ? '取消收藏' : '收藏'
                const hide = isHidden ? '取消隐藏' : '隐藏'
                const canOrder = row.provider.models.length > 1 && !!model
                return (
                  <div key={refKey(row)}>
                    {(index === 0 || group(rows[index - 1]!) !== group(row)) && (
                      <div className="picker-group">{group(row)}</div>
                    )}
                    <div className="picker-row" data-provider={providerId} data-hidden={isHidden}>
                      <button
                        data-model={model}
                        disabled={busy}
                        aria-pressed={!!activeRow}
                        title={[row.label, row.providerName, row.provider.baseUrl].filter(Boolean).join(' · ')}
                        onClick={() => choose(row)}
                      >
                        <span>{row.label}</span>
                        <small>{row.direct?.id === null ? row.direct.profile.model : row.providerName}</small>
                        {activeRow && <Check />}
                      </button>
                      {providerId !== 'assistant' && (
                        <>
                          {canOrder && (
                            <button
                              aria-label="组内置顶"
                              title="组内置顶"
                              disabled={busy}
                              onClick={() =>
                                edit({
                                  ...prefs,
                                  order: {
                                    ...prefs.order,
                                    [providerId]: [
                                      model,
                                      ...(prefs.order[providerId] ?? []).filter((n) => n !== model),
                                    ],
                                  },
                                })
                              }
                            >
                              <ArrowUpToLine />
                            </button>
                          )}
                          <button
                            title={star}
                            aria-label={star}
                            disabled={busy}
                            onClick={() =>
                              edit({
                                ...prefs,
                                favorites: favorite
                                  ? prefs.favorites.filter((f) => !sameModel(f, row))
                                  : [...prefs.favorites, { providerId, model }],
                              })
                            }
                          >
                            <Star fill={favorite ? 'currentColor' : 'none'} />
                          </button>
                          <button
                            title={hide}
                            aria-label={hide}
                            disabled={busy}
                            onClick={() =>
                              edit({
                                ...prefs,
                                hidden: {
                                  ...prefs.hidden,
                                  [providerId]: isHidden
                                    ? hiddenNames.filter((n) => n !== model)
                                    : [...hiddenNames, model],
                                },
                              })
                            }
                          >
                            {isHidden ? <Eye /> : <EyeOff />}
                          </button>
                          <button
                            className="set-default"
                            disabled={busy}
                            title={['仅用于后续新对话', row.provider.baseUrl].filter(Boolean).join(' · ')}
                            aria-label={'设为新对话默认 ' + row.label}
                            onClick={() => void apply(row, true)}
                          >
                            {setDefault ? '已默认' : '设为默认'}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
              {loading ? (
                <p role="status">正在获取可用模型…</p>
              ) : (
                !rows.length && (
                  <p>
                    {query
                      ? '没有匹配的模型'
                      : options.length
                        ? '模型已隐藏，请选择「显示隐藏」。'
                        : '尚无可用模型，请添加提供方。'}
                  </p>
                )
              )}
            </div>
            {warning && <p>{warning}</p>}
            {reason ? (
              <p>{reason}</p>
            ) : (
              pending && (
                <div className="picker-review">
                  {changed && main && (
                    <div className="picker-impact">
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
                      {httpWarning(main.baseUrl) && <p className="http-warning">{httpWarning(main.baseUrl)}</p>}
                    </div>
                  )}
                  {main && !remote && pending.efforts.length > 0 && (
                    <label>
                      推理强度
                      <EffortSelect
                        temporary
                        disabled={busy}
                        format={main.format}
                        saved={effortsFor(main.format).find((e) => e === pending.saved)}
                        value={effortsFor(main.format).find((e) => e === pendingEffort)}
                        change={(e) => setEffort(e ?? '')}
                      />
                    </label>
                  )}
                  {!main && (
                    <>
                      {pending.gateway && (
                        <div className="picker-impact">
                          <p>
                            对话、项目指令和工具结果将发送到 {pending.gateway.baseUrl}
                            /responses，授权目录或首次发送后网关固定。
                          </p>
                          {pending.gateway.format === 'openai' && (
                            <p>请核对该地址支持 Responses 流式输出与工具调用。</p>
                          )}
                          {pending.gateway.baseUrl.startsWith('http:') && (
                            <p className="http-warning">HTTP 会明文传输内容和 API Key，请仅在可信网络使用。</p>
                          )}
                        </div>
                      )}
                      {!!pending.efforts.length && (
                        <fieldset
                          className="effort-options"
                          aria-label="Codex reasoning effort"
                          aria-describedby="codex-effort-hint"
                          disabled={busy}
                        >
                          <legend>推理强度</legend>
                          <div className="effort-grid">
                            {[...new Set(['', ...pending.efforts])].map((value) => (
                              <label key={value}>
                                <input
                                  type="radio"
                                  name="codex-effort"
                                  value={value}
                                  checked={pendingEffort === value}
                                  onChange={() => setEffort(value)}
                                />
                                {value || (pending.saved ? 'Default · ' + pending.saved : 'Default')}
                              </label>
                            ))}
                          </div>
                          <small id="codex-effort-hint" aria-live="polite">
                            {effortHint(
                              pendingEffort || pending.saved,
                              codexRequestEffort(pendingEffort || pending.saved, pending.ultra),
                            ) || '模型和推理强度仅用于当前对话。'}
                          </small>
                        </fieldset>
                      )}
                    </>
                  )}
                </div>
              )
            )}
            {error && <p role="alert">{error}</p>}
            <div className="picker-actions">
              <button
                disabled={busy}
                onClick={() => {
                  setOpen(false)
                  control.manage()
                }}
              >
                <SlidersHorizontal />
                {remote ? '账号与服务器' : '提供方管理'}
              </button>
              {codex && (
                <button
                  className="provider-account"
                  disabled={busy || active}
                  onClick={() => {
                    setOpen(false)
                    codex.account()
                  }}
                >
                  账号
                </button>
              )}
              {pending && showApply && !reason ? (
                <button
                  className="apply-model"
                  disabled={busy || disabled || (!!main && !routeId)}
                  onClick={() => void apply(pending)}
                >
                  {busy ? '正在切换…' : blank ? '选用模型' : '确认切换'}
                </button>
              ) : (
                <span>{busy ? '正在处理…' : '仅当前对话生效'}</span>
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  )
}
