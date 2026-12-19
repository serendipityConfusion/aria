import { Check, ChevronDown, SlidersHorizontal, X, Search, Layers, Cloud, Laptop, Undo2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationModel, ConversationModelChange, ModelPanel } from '@aria/contracts'
import { api, assistant, message, localCore, remote } from './api'
import { defaultLabel, serverBinding } from './new-chat-model'
import { listDrafts, checkDraft, modelBindings, saveDraft, type LocalDraft } from './model-drafts'
import { httpWarning, localChange, localProblem, localSelection, isLocal } from './local-model'
import { ModelCatalog } from './ModelCatalog'
import { useAnchoredPicker } from './useAnchoredPicker'
import './picker.css'

type Props = {
  current: ConversationModel | undefined
  defaultBinding: string | null
  saveDefault: (binding: string | null) => void
  fallback: string
  routeId: string | undefined
  disabled: boolean
  active: boolean
  offline: boolean
  requested: { id: string | undefined } | null
  clearRequest: () => void
  manage: () => void
  select: (change: ConversationModelChange) => Promise<void>
}

export function ModelPicker({
  current,
  defaultBinding,
  saveDefault,
  fallback,
  routeId,
  disabled,
  active,
  offline,
  manage,
  select,
  requested,
  clearRequest,
}: Props) {
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState<string>()
  const [open, setOpen] = useState(false)
  const [locals, setLocals] = useState<LocalDraft[]>([])
  const [choices, setChoices] = useState<ModelPanel>()
  const [candidate, setPending] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [defaults, setDefaults] = useState(false)
  const defaultId =
    defaultBinding === null
      ? null
      : isLocal(defaultBinding)
        ? defaultBinding
        : (choices?.profiles.find((p) => serverBinding(p) === defaultBinding)?.id ?? 'unavailable')
  const selected = defaults ? defaultId : (current?.id ?? null)
  const pending = candidate === undefined ? selected : candidate
  const blocked = active && !defaults
  useEffect(() => {
    if (requested && !disabled) {
      setError('')
      setChoices(undefined)
      setDefaults(requested.id === undefined && !remote)
      setPending(requested.id)
      setOpen(true)
      clearRequest()
    }
  }, [requested, disabled, clearRequest])
  const { dialog, trigger } = useAnchoredPicker(open, search)
  useLayoutEffect(() => {
    if (open) {
      setQuery('')
      setGroup(undefined)
    }
  }, [open])
  useEffect(() => {
    if (!open) {
      setLocals([])
      setChoices(undefined)
      return
    }
    let disposed = false
    Promise.all([api<ModelPanel>('models'), remote ? [] : listDrafts().catch(() => [])])
      .then(([data, drafts]) => {
        if (disposed) return
        setLocals(drafts.filter((d) => !localProblem(d.profile)))
        if (data.profiles.some((entry) => entry.conversationCount === undefined)) {
          setError('当前服务端版本尚不支持会话模型，请重启新版服务。')
          return
        }
        setChoices(data)
      })
      .catch((e) => {
        if (!disposed) setError(message(e))
      })
    return () => {
      disposed = true
    }
  }, [open])
  const inherited = choices?.profiles.find((p) => p.id === choices.effective.main)
  const pinned = choices?.profiles.find((p) => p.id === pending)
  const entry = locals.find((d) => localSelection(d, pending))
  const local = entry && localSelection(entry, pending)
  const tab = group ?? entry?.localId ?? 'all'
  const provider = locals.find((d) => d.localId === tab)
  const queryText = query.trim().toLowerCase()
  const options: { id: string | null; model: string; detail: string; local?: LocalDraft }[] = [
    ...(inherited && !defaults ? [{ id: null, model: '跟随助手默认', detail: inherited.model }] : []),
    ...locals
      .filter((d) => queryText || tab === 'all' || tab === d.localId)
      .flatMap((d) =>
        modelBindings(d).map(({ model, binding }) => ({
          id: 'local:' + binding,
          model,
          local: d,
          detail: d.profile.name + (model === d.profile.model ? ' · 入口默认' : ''),
        })),
      ),
    ...(queryText || !provider
      ? (choices?.profiles.map((p) => ({ id: p.id, model: p.model, detail: p.name })) ?? [])
      : []),
  ].filter((o) => !queryText || (o.model + ' ' + o.detail).toLowerCase().includes(queryText))
  if (queryText) {
    const rank = (model: string) =>
      model.toLowerCase() === queryText ? 0 : model.toLowerCase().startsWith(queryText) ? 1 : 2
    options.sort((a, b) => rank(a.model) - rank(b.model))
  }
  useEffect(() => {
    const results = list.current
    if (!results) return
    results.scrollTop = 0
    if (!queryText) results.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [tab, queryText, choices, pending])
  function browse(next: string, reset = true) {
    if (reset) setPending(selected)
    setGroup(next)
    setQuery('')
    setError('')
    if (!matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true })
  }
  function mode(next: boolean) {
    setDefaults(next)
    setPending(next ? defaultId : (current?.id ?? null))
    browse('all', false)
  }
  function pick(id: string | null, source?: LocalDraft) {
    if (blocked || busy || disabled) return
    setError('')
    if (!defaults && source && localSelection(source, selected) && id !== selected) {
      void apply(id)
      return
    }
    setPending(id)
    browse(source?.localId ?? 'all', false)
  }
  function choose(draft: LocalDraft, name: string) {
    const model = modelBindings(draft).find((m) => m.model === name)
    if (model) {
      setPending('local:' + model.binding)
      setError('')
      setQuery('')
    }
  }
  const main = local?.profile ?? pinned ?? inherited
  const compact = local?.profile ?? pinned ?? choices?.profiles.find((p) => p.id === choices.effective.compact)
  const changed = pending !== selected && (!pending || !!pinned || !!local)
  async function apply(target: string | null = pending) {
    if (!choices || !routeId || target === selected || busy || blocked || disabled) return
    const draft = locals.find((d) => localSelection(d, target))
    const chosen = draft && localSelection(draft, target)
    if (isLocal(target) && (!chosen || !choices.localModels)) return
    if (target && !chosen && !choices.profiles.some((p) => p.id === target)) return
    setBusy(true)
    setError('')
    try {
      if (chosen) await checkDraft(chosen)
      if (defaults) {
        if (target === null || chosen) saveDefault(target)
        else {
          const binding = pinned && serverBinding(pinned)
          if (!binding) throw Error('请更新服务端，再设置新对话默认模型。')
          saveDefault(binding)
        }
      } else
        await select({
          ...(chosen ? localChange(chosen) : { id: target }),
          confirm: true,
          revision: choices.revision,
          modelRouteId: routeId,
        })
      setOpen(false)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const label = current?.profile === 'demo' ? '本地演示' : (current?.model ?? fallback) || '选择模型'
  return (
    <>
      <button
        ref={trigger}
        className={'model-trigger status ' + (offline ? 'offline' : '')}
        aria-label="选择会话模型"
        title={current?.model ? (current.id ? current.name : '跟随助手默认') + ' · ' + current.destination : label}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setChoices(undefined)
          setDefaults(false)
          setPending(current?.id ?? null)
          setError('')
          setOpen(true)
        }}
      >
        <span>{offline ? '正在重连' : (isLocal(current?.id) ? '本机 · ' : remote ? '远端 · ' : '') + label}</span>
        <ChevronDown />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="model-picker"
            aria-label="选择会话模型"
            onClick={(e) => {
              if (e.target !== dialog.current || busy) return
              const box = e.currentTarget.getBoundingClientRect()
              if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
                setOpen(false)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
              const rows = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])
              const index = rows.indexOf(e.target as HTMLButtonElement)
              if (e.target !== search.current && index < 0) return
              if (e.key === 'Enter') {
                if (index < 0 && queryText) {
                  e.preventDefault()
                  rows[0]?.click()
                }
                return
              }
              e.preventDefault()
              const next = index + (e.key === 'ArrowDown' ? 1 : -1)
              if (next < 0) search.current?.focus()
              else rows[next]?.focus()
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
                readOnly={!choices || busy}
                aria-label="搜索模型"
                placeholder="搜索模型或入口…"
                autoComplete="off"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setPending(selected)
                  setError('')
                }}
              />
              <button aria-label="关闭模型选择" disabled={busy} onClick={() => setOpen(false)}>
                <X />
              </button>
            </div>
            {!remote && choices && (
              <>
                <div className="picker-mode" role="group" aria-label="模型使用范围">
                  <button disabled={busy} aria-pressed={!defaults} onClick={() => mode(false)}>
                    当前对话
                  </button>
                  <button disabled={busy} aria-pressed={defaults} onClick={() => mode(true)}>
                    新对话默认模型
                  </button>
                </div>
                {defaults && (
                  <div className="picker-preference">
                    <p>
                      仅用于{localCore ? '这台 Mac' : '此浏览器'}的{assistant === 'life' ? '生活助手' : '工作助手'}
                      新对话。
                      <br />
                      {defaultLabel(choices, locals, defaultBinding)}
                    </p>
                    {defaultBinding !== null && (
                      <button disabled={busy} onClick={() => void apply(null)}>
                        清除默认模型
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
            {choices ? (
              <div className="picker-body">
                {!!locals.length && !queryText && (
                  <nav className="picker-providers" aria-label="模型入口">
                    <button disabled={busy} aria-pressed={tab === 'all'} onClick={() => browse('all')}>
                      <Layers />
                      全部模型
                    </button>
                    {locals.map((d) => (
                      <button
                        key={d.localId}
                        disabled={busy || !choices.localModels}
                        aria-pressed={tab === d.localId}
                        title={d.profile.name + ' · ' + d.profile.baseUrl}
                        onClick={() => browse(d.localId)}
                      >
                        <Laptop />
                        <span>{d.profile.name}</span>
                      </button>
                    ))}
                    {!localCore && (
                      <button disabled={busy} aria-pressed={tab === 'server'} onClick={() => browse('server')}>
                        <Cloud />
                        服务端
                      </button>
                    )}
                  </nav>
                )}
                <div className="picker-options">
                  {choices.localModels && provider && !blocked && !queryText && (
                    <ModelCatalog
                      key={provider.localId}
                      mode="picker"
                      profile={provider.profile}
                      saved={provider}
                      models={provider.models?.map((m) => m.model) ?? []}
                      disabled={busy || disabled}
                      selected={localSelection(provider, pending)?.profile.model ?? provider.profile.model}
                      choose={(name) => choose(provider, name)}
                      update={async (models, name) => {
                        setBusy(true)
                        try {
                          const next = await saveDraft(provider.profile, provider.serverRevision, provider, { models })
                          setLocals((prev) => prev.map((d) => (d.localId === next.localId ? next : d)))
                          if (name) choose(next, name)
                        } finally {
                          setBusy(false)
                        }
                      }}
                    />
                  )}
                  <div ref={list} className="picker-list" role="group" aria-label="可用模型">
                    {options.map((o) => (
                      <button
                        key={o.id ?? 'follow'}
                        type="button"
                        disabled={busy || blocked || (!!o.local && !choices.localModels)}
                        aria-pressed={pending === o.id}
                        title={o.model + ' · ' + o.detail}
                        onClick={() => pick(o.id, o.local)}
                      >
                        {o.id === null ? <Undo2 /> : o.local ? <Laptop /> : <Cloud />}
                        <span>{o.model}</span>
                        {(!provider || queryText || !o.id) && <small>{o.detail}</small>}
                        {pending === o.id && <Check />}
                      </button>
                    ))}
                    {!options.length && (
                      <p>
                        {queryText
                          ? '没有匹配的模型'
                          : remote
                            ? '服务器尚未提供模型。'
                            : localCore
                              ? '尚无可用模型，请添加本机模型或登录服务器。'
                              : '尚无可用模型，请前往模型管理。'}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              !error && <p role="status">正在获取可用模型…</p>
            )}
            {!!locals.length && choices && !choices.localModels && (
              <p role="alert">请重启新版服务并刷新页面以启用本机直连。</p>
            )}
            {provider && !queryText && provider !== entry && httpWarning(provider.profile.baseUrl) && (
              <p className="http-warning">{httpWarning(provider.profile.baseUrl)}</p>
            )}
            {!changed && local && httpWarning(local.profile.baseUrl) && (
              <p className="http-warning">{httpWarning(local.profile.baseUrl)}</p>
            )}
            {blocked ? (
              <p>请先完成或停止当前任务，再切换模型。</p>
            ) : changed && main && compact ? (
              <div className="picker-impact">
                <p>
                  {defaults ? '新对话和上下文压缩将使用' : '后续对话和上下文压缩将使用'} <strong>{main.model}</strong>
                  {main !== compact ? ' 和 ' + compact.model : ''}
                  {defaults ? '，已有对话保持不变。' : '，可能包含已有消息和摘要。'}
                </p>
                {main.baseUrl !== 'local' && (
                  <p>
                    {main.baseUrl}
                    {main.proxy ? ' · 代理 ' + main.proxy : ''}
                  </p>
                )}
                {compact !== main && (
                  <p>
                    压缩入口 · {compact.baseUrl}
                    {compact.proxy ? ' · 代理 ' + compact.proxy : ''}
                  </p>
                )}
                {localCore && local && (
                  <p>
                    Mac
                    直连模型，密钥仅发送给模型服务。对话和任务保存在本机。已授权目录的读取结果可能发给该模型，日历不可用。
                  </p>
                )}
                {!localCore && local && (
                  <p>
                    由此客户端直连。密钥只发给模型服务，Aria
                    服务端仍负责对话和任务处理。文件按会话目录授权，日历不可用。
                  </p>
                )}
                {local && httpWarning(local.profile.baseUrl) && (
                  <p className="http-warning">{httpWarning(local.profile.baseUrl)}</p>
                )}
                {!remote &&
                  pinned &&
                  (pinned.id !== choices?.effective.main || pinned.id !== choices?.effective.compact) && (
                    <p>接收方与助手默认配置不同时，文件按会话目录授权，日历不可用。</p>
                  )}
              </div>
            ) : null}
            {error && <p role="alert">{error}</p>}
            <div className="picker-actions">
              <button
                disabled={busy}
                onClick={() => {
                  setOpen(false)
                  manage()
                }}
              >
                <SlidersHorizontal />
                {remote ? '账号与服务器' : '模型管理'}
              </button>
              {changed ? (
                <button
                  className="apply-model"
                  disabled={busy || blocked || disabled || !choices || !routeId || (!!local && !choices.localModels)}
                  onClick={() => void apply()}
                >
                  {defaults ? (busy ? '正在保存…' : '保存默认模型') : busy ? '正在切换…' : '确认切换'}
                </button>
              ) : (
                <span>
                  {busy ? '正在处理…' : defaults ? '选中模型后保存' : local ? '同入口点选即切换' : '仅当前对话生效'}
                </span>
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  )
}
