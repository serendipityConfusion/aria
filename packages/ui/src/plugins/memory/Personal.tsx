import { recordUsage } from '../../usage-metric'
import { SemanticSearch } from './SemanticSearch'
import { TodoCalendar, WeeklyReview } from './Todo'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bookmark,
  BookmarkCheck,
  Circle,
  CircleCheck,
  Info,
  Pencil,
  Plus,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import type {
  ChatSnapshot,
  CodexSnapshot,
  PersonalItem,
  PersonalKind,
  PersonalSource,
  PersonalRef,
} from '@aria/contracts'
import { api, ApiError, assistant, message } from '../../api'
import { ref, type Editor, type Personal } from './useMemoryPlugin'
import { Sheet } from './Sheet'
import { ImportSheet, BatchSheet } from './Manage'
import { useSuggestions } from './useSuggestions'
import './personal.css'

import {
  personalKinds as kinds,
  personalMaxChars,
  personalCapacity,
  personalBytes,
  personalSize,
  searchPersonal,
} from '@aria/contracts/personal'
const categories = Object.keys(kinds) as PersonalKind[]
const name = assistant === 'life' ? '生活助手' : '工作助手'
const empty = (kind: PersonalKind): Editor => ({ draft: { kind, text: '', pinned: false } })

export function MemoryOverlays({ personal }: { personal: Personal }) {
  if (!personal.enabled) return null
  return (
    <>
      {personal.learned ? (
        <MemoryUndo key={personal.learned.version} item={personal.learned} personal={personal} />
      ) : (
        !!personal.saved && (
          <div className="memory-saved" role="status">
            <Bookmark />
            已保存到个人记忆
          </div>
        )
      )}
      {personal.editor && <MemoryEditor personal={personal} data={personal.editor} />}
    </>
  )
}

function MemoryUndo({ item, personal }: { item: PersonalItem; personal: Personal }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { setLearned } = personal
  useEffect(() => {
    if (busy || error) return
    const timer = window.setTimeout(() => setLearned(undefined), 12000)
    return () => window.clearTimeout(timer)
  }, [item.version, busy, error, setLearned])
  return (
    <div className="memory-saved memory-undo" role="status">
      <BookmarkCheck aria-hidden="true" />
      <span>
        <strong>{error || (item.pinned ? '已自动记住' : '附带额度已满，已保存到本机')}</strong>
        <small>{item.text}</small>
      </span>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          try {
            await personal.change({ action: 'delete', ...ref(item) })
            recordUsage('undo')
            setLearned(undefined)
          } catch (e) {
            setError(message(e))
            setBusy(false)
          }
        }}
      >
        撤销
      </button>
      <button aria-label="收起提示" disabled={busy} onClick={() => setLearned(undefined)}>
        <X />
      </button>
    </div>
  )
}
function MemoryEditor({ data, personal }: { data: Editor; personal: Personal }) {
  const [draft, setDraft] = useState(data.draft)
  const [labels, setLabels] = useState(data.item?.tags?.join('，') ?? '')
  const tags = [
    ...new Set(
      labels
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ]
  const badTags = tags.length > 12 || tags.some((tag) => tag.length > 32)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const close = () => personal.setEditor(undefined)
  const tooLong = draft.text.length > personalMaxChars
  const submit = async () => {
    if (busy || !draft.text.trim() || tooLong || badTags) return
    setBusy(true)
    try {
      await personal.change({
        action: 'save',
        entry: { ...draft, tags },
        ...(data.item ? ref(data.item) : data.source ? { source: data.source } : {}),
      })
      close()
    } catch (e) {
      setBusy(false)
      setFailure(message(e))
    }
  }
  return (
    <Sheet title={data.item ? '编辑个人记忆' : '保存到个人记忆'} close={close} busy={busy}>
      <p>
        {name} · 仅保存在这台 Mac。{data.source && '保存前可删减回复内容。'}
      </p>
      <label className="memory-kind">
        分类
        <select
          aria-label="记忆分类"
          value={draft.kind}
          disabled={busy}
          onChange={(e) =>
            setDraft({
              ...draft,
              kind: e.target.value as PersonalKind,
              pinned: e.target.value !== 'todo' && draft.pinned,
            })
          }
        >
          {categories.map((k) => (
            <option key={k} value={k}>
              {kinds[k]}
            </option>
          ))}
        </select>
      </label>
      <textarea
        autoFocus
        aria-label="记忆内容"
        value={draft.text}
        disabled={busy}
        onChange={(e) => setDraft({ ...draft, text: e.target.value })}
        placeholder={draft.kind === 'todo' ? '接下来要做什么？' : '写下希望 Aria 记住的内容…'}
      />
      <small className="memory-count">
        {draft.text.length} / {personalMaxChars}
      </small>
      <label className="memory-kind">
        标签
        <input
          aria-label="记忆标签"
          disabled={busy}
          placeholder="用逗号分隔"
          value={labels}
          onChange={(e) => setLabels(e.target.value)}
        />
      </label>
      {badTags && <p role="alert">最多 12 个标签，每个不超过 32 字。</p>}
      {tooLong && <p role="alert">请将内容精简到 {personalMaxChars} 字以内。</p>}
      {draft.kind !== 'todo' && (
        <>
          <label className="memory-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={draft.pinned}
              onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })}
            />
            每次发消息时附带
          </label>
          <p>
            开启后，{name}
            会把内容随普通消息发给所选模型，切换模型后仍生效。可在发送前移除，已发送的内容可能留在对话历史中。
          </p>
        </>
      )}
      {failure && <p role="alert">{failure}</p>}
      <footer>
        <button disabled={busy} onClick={close}>
          取消
        </button>
        <button className="memory-primary" disabled={busy || tooLong || badTags || !draft.text.trim()} onClick={submit}>
          保存
        </button>
      </footer>
    </Sheet>
  )
}

export function MemoryBadge({
  personal,
  disabled,
  text = '',
}: {
  personal: Personal
  disabled: boolean
  text?: string
}) {
  const { selected, setPreview } = personal
  const [notice, setNotice] = useState('')
  const excludedKey = [...selected.map((item) => item.id), ...personal.excluded].join(',')
  const suggestions = useSuggestions(personal.items, personal.enabled && personal.loaded ? text : '', excludedKey)
  const shown = useRef(new Set<string>())
  const group = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!text.trim() || !personal.enabled) shown.current.clear()
    if (!group.current || !suggestions.length) return
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      for (const item of suggestions) {
        if (shown.current.has(item.version)) continue
        shown.current.add(item.version)
        recordUsage('shown')
      }
    })
    observer.observe(group.current)
    return () => observer.disconnect()
  }, [suggestions, text, personal.enabled])
  if (personal.enabled && personal.failure)
    return (
      <button className="memory-reload" disabled={disabled} onClick={() => void personal.refresh()}>
        记忆加载失败，点击重试
      </button>
    )
  if (!personal.enabled || (!selected.length && !personal.policy.enabled && !suggestions.length)) return null
  const active = selected.length > 0 || personal.policy.enabled
  return (
    <div className="memory-badge">
      {active && (
        <button
          disabled={disabled}
          title={
            personal.suspendAutomatic
              ? '交接首轮不自动记忆，可查看本次引用'
              : selected.length
                ? '查看本次附带的个人记忆'
                : '调整本次自动记忆'
          }
          onClick={() => setPreview(true)}
        >
          <Bookmark fill={selected.length ? 'currentColor' : 'none'} />
          {personal.policy.enabled ? (personal.paused ? '本次不记' : '自动记忆') : '个人记忆'}
        </button>
      )}
      {active && (
        <button
          aria-label="本次全部移除"
          hidden={!selected.length}
          title="本次全部移除"
          disabled={disabled}
          onClick={() => {
            for (const item of selected) personal.skip(item)
            setPreview(false)
          }}
        >
          <X />
        </button>
      )}
      {suggestions.length > 0 && (
        <div ref={group} className="memory-suggest" role="group" aria-label="相关记忆">
          <span>相关记忆</span>
          {suggestions.map((item) => (
            <button
              key={item.id}
              disabled={disabled}
              title={item.text}
              onClick={() => {
                try {
                  personal.attach(item)
                  recordUsage('attached')
                  setNotice('')
                } catch (e) {
                  setNotice(message(e))
                }
              }}
            >
              {kinds[item.kind]} · {item.text.length > 18 ? item.text.slice(0, 18) + '…' : item.text}
            </button>
          ))}
        </div>
      )}
      {notice && <p role="alert">{notice}</p>}
      {personal.preview && (
        <Sheet title="本次个人记忆" close={() => setPreview(false)}>
          {personal.policy.enabled && (
            <label className="memory-check">
              <input
                type="checkbox"
                disabled={personal.suspendAutomatic}
                checked={!personal.paused}
                onChange={(e) => personal.setPaused(!e.target.checked)}
              />
              允许从本条消息自动记忆
            </label>
          )}
          <p>
            {selected.length
              ? '以下记忆会发给所选模型，可能留在对话历史中。移除仅对本次生效。'
              : '本次不附带已有记忆。'}
          </p>
          {selected.map((i) => (
            <div key={i.id} className="memory-preview">
              <div>
                <small>{kinds[i.kind]}</small>
                <p>{i.text}</p>
              </div>
              <button aria-label="本次移除" onClick={() => personal.skip(i)}>
                <X />
              </button>
            </div>
          ))}
        </Sheet>
      )}
    </div>
  )
}

export function PendingItems({ personal, open }: { personal: Personal; open: () => void }) {
  if (!personal.remaining.length) return null
  return (
    <button
      className="memory-pending"
      onClick={() => {
        personal.setFilter('todo')
        open()
      }}
    >
      <CircleCheck />
      {personal.remaining.length} 项待办
    </button>
  )
}

const date = (time: number) =>
  new Date(time).toLocaleString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
export function PersonalPage({ personal: p, back }: { personal: Personal; back: () => void }) {
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [deleting, setDeleting] = useState<PersonalItem>()
  const [confirming, setConfirming] = useState(false)
  const [schedule, setSchedule] = useState<PersonalItem>()
  const [weekly, setWeekly] = useState(false)
  const [importing, setImporting] = useState(false)
  const [batch, setBatch] = useState<'merge' | 'deleteMany'>()
  const [checked, setChecked] = useState<PersonalItem[]>([])
  const [limit, setLimit] = useState(40)
  const bytes = useMemo(() => personalSize(p.items), [p.items])
  const duplicates = useMemo(() => {
    const groups = new Map<string, PersonalItem[]>()
    for (const item of p.items) {
      if (item.kind === 'todo') continue
      const group = groups.get(item.text)
      if (group) group.push(item)
      else groups.set(item.text, [item])
    }
    return [...groups.values()].filter((group) => group.length > 1)
  }, [p.items])
  const [original, setOriginal] = useState<string>()
  useEffect(() => {
    void p.refresh()
  }, [p.refresh])
  const pool = useMemo(() => p.items.filter((i) => p.filter === 'all' || i.kind === p.filter), [p.items, p.filter])
  const [semantic, setSemantic] = useState<{ pool: PersonalItem[]; query: string; results: PersonalItem[] }>()
  const lexical = useMemo(
    () => searchPersonal(p.items, query, { kind: p.filter, limit: personalCapacity }).map((hit) => hit.item),
    [p.items, query, p.filter],
  )
  const ranked = semantic?.pool === pool && semantic.query === query
  const matches = ranked ? semantic.results : lexical
  useEffect(() => setLimit(40), [query, p.filter, ranked])
  useEffect(
    () => setChecked((current) => current.filter((i) => p.items.some((item) => item.version === i.version))),
    [p.items],
  )
  async function act(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setFailure('')
    try {
      await work()
    } catch (e) {
      setFailure(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function showSource(source: PersonalSource) {
    const text =
      source.engine === 'codex'
        ? (await api<CodexSnapshot>('agent/poll', { id: source.conversation })).entries.find(
            (e) => e.id === source.message && (source.user ? e.kind === 'user' : ['answer', 'plan'].includes(e.kind)),
          )?.text
        : (await api<ChatSnapshot>('conversations/' + encodeURIComponent(source.conversation))).messages.find(
            (m) => String(m.seq) === source.message && m.role === (source.user ? 'user' : 'assistant'),
          )?.content
    if (!text) throw new ApiError('NOT_FOUND')
    setOriginal(text)
  }
  return (
    <section className="memory-page">
      <p>记忆加密保存在这台 Mac，与{assistant === 'life' ? '工作' : '生活'}助手分开。</p>
      <div className="memory-auto">
        <div>
          <strong>自动记忆 · 实验功能</strong>
          <p>
            {p.policy.enabled
              ? '从新消息中记住长期偏好和个人资料，后续对话自动附带。关闭后，自动记住的内容停止随消息附带，仍保留在本机。'
              : '只保存你手动选择的内容。开启后，Aria 会从新消息中判断哪些内容值得记住。'}
          </p>
        </div>
        <button
          role="switch"
          aria-label="自动记忆"
          aria-checked={p.policy.enabled}
          disabled={busy || !p.loaded}
          onClick={() => {
            if (p.policy.enabled) void act(() => p.configure(false))
            else {
              setFailure('')
              setConfirming(true)
            }
          }}
        >
          <span />
        </button>
      </div>
      {confirming && (
        <Sheet title={'为' + name + '开启自动记忆？'} close={() => setConfirming(false)} busy={busy}>
          <div className="memory-consent">
            <section>
              <Bookmark aria-hidden="true" />
              <h3>只从新消息中提取</h3>
              <p>模型在回复时会提取你明确表达的长期偏好、习惯或个人资料，不从旧对话中补录。记忆加密保存在本机。</p>
            </section>
            <section>
              <Send aria-hidden="true" />
              <h3>后续对话自动附带</h3>
              <p>记忆会随普通消息发给所选模型，切换模型后仍会附带。超出附带额度的新记忆仅保存在本机。</p>
            </section>
            <section>
              <SlidersHorizontal aria-hidden="true" />
              <h3>发送前可调整</h3>
              <p>你可以查看或移除附带的记忆，也可以暂停本次记忆。关闭或撤销不会清除已发送的历史记录。</p>
            </section>
            <p>
              <Info aria-hidden="true" />
              模型可能误判，请避免输入敏感信息。
            </p>
          </div>
          {failure && <p role="alert">{failure}</p>}
          <footer>
            <button disabled={busy} onClick={() => setConfirming(false)}>
              取消
            </button>
            <button
              className="memory-primary"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await p.configure(true)
                  setConfirming(false)
                })
              }
            >
              开启自动记忆
            </button>
          </footer>
        </Sheet>
      )}
      {(p.items.length >= personalCapacity || bytes >= personalBytes) && (
        <p role="alert">记忆空间已满，请删除部分内容后再保存。</p>
      )}
      {p.items.length > 0 && <p>「引用一次」会返回对话，等你发送时交给所选模型。已发送的内容可能保留在历史中。</p>}
      <div className="memory-tools">
        <label>
          <Search />
          <input
            type="search"
            aria-label="搜索个人记忆"
            placeholder="搜索内容、标签或来源"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <button disabled={busy || !p.loaded} onClick={() => setImporting(true)}>
          导入
        </button>
        <button
          className="memory-primary"
          disabled={busy || !p.loaded || !!p.failure}
          onClick={() => p.setEditor(empty(p.filter === 'all' ? 'memory' : p.filter))}
        >
          <Plus />
          新增
        </button>
      </div>
      {!!duplicates.length && (
        <details className="memory-duplicates">
          <summary>发现 {duplicates.length} 组相同内容</summary>
          {duplicates.map((group) => (
            <button
              key={group[0]!.id}
              onClick={() => {
                setChecked(group)
                setBatch('merge')
              }}
            >
              核对合并 {group.length} 条 · {group[0]!.text.slice(0, 48)}
            </button>
          ))}
        </details>
      )}
      <SemanticSearch
        query={query}
        pool={pool}
        checked={checked}
        show={(results) => setSemantic(results ? { query, pool, results } : undefined)}
      />
      {ranked && (
        <p role="status">
          已按混合相关度排序 · <button onClick={() => setSemantic(undefined)}>恢复关键词搜索</button>
        </p>
      )}
      <div className="memory-filters">
        {(['all', ...categories] as const).map((k) => (
          <button key={k} aria-pressed={p.filter === k} onClick={() => p.setFilter(k)}>
            {k === 'all' ? '全部' : kinds[k]}
            {k === 'todo' && p.remaining.length ? ' ' + p.remaining.length : ''}
          </button>
        ))}
      </div>
      {p.failure ? (
        <p role="alert">
          {p.failure}
          <button onClick={() => void p.refresh()}>重试</button>
        </p>
      ) : !p.loaded ? (
        <p>正在加载…</p>
      ) : (
        !matches.length && (
          <div className="memory-empty">
            <Bookmark />
            <h3>{query ? '没有找到匹配的内容' : p.filter === 'todo' ? '还没有待办' : '还没有保存内容'}</h3>
            {!query && p.filter === 'all' && <p>试着记下一条偏好，例如「回答时先给结论，再展开细节」。</p>}
            <p>{query ? '换个关键词试试。' : '点击「新增」，或在对话回复下方点书签保存。'}</p>
          </div>
        )
      )}
      {failure && !deleting && !confirming && <p role="alert">{failure}</p>}
      {p.filter === 'todo' && (
        <button disabled={!p.loaded} onClick={() => setWeekly(true)}>
          生成周回顾
        </button>
      )}
      {schedule && <TodoCalendar item={schedule} close={() => setSchedule(undefined)} />}
      {weekly && <WeeklyReview items={p.items} close={() => setWeekly(false)} />}
      {importing && <ImportSheet usedBytes={bytes} personal={p} close={() => setImporting(false)} />}
      {batch && <BatchSheet personal={p} action={batch} picked={checked} close={() => setBatch(undefined)} />}
      {!!checked.length && (
        <div className="memory-batch">
          <strong>已选 {checked.length} 条</strong>
          <button onClick={() => setChecked([])}>取消选择</button>
          <button
            disabled={checked.length < 2 || checked.some((i) => i.kind === 'todo')}
            onClick={() => setBatch('merge')}
          >
            合并记忆
          </button>
          <button onClick={() => setBatch('deleteMany')}>批量删除</button>
        </div>
      )}
      {matches.slice(0, limit).map((i) => (
        <div key={i.id} className="memory-row">
          <div className="memory-meta">
            <input
              type="checkbox"
              aria-label={'选择记忆 ' + i.text.slice(0, 24)}
              checked={checked.some((c) => c.version === i.version)}
              onChange={(e) => setChecked(e.target.checked ? [...checked, i] : checked.filter((c) => c.id !== i.id))}
            />
            <strong>{kinds[i.kind]}</strong>
            {i.tags?.map((tag) => (
              <button key={tag} onClick={() => setQuery(tag)}>
                #{tag}
              </button>
            ))}
            {i.automatic && <span>自动记住</span>}
            {i.automatic && !i.pinned && <span>仅本机</span>}
            {i.pinned && <span>随消息附带</span>}
            {i.done && <span>已完成</span>}
            <time title={'创建于 ' + date(i.created)}>{date(i.updated)}</time>
          </div>
          <div className="memory-body">
            {i.kind === 'todo' && (
              <button
                disabled={busy}
                aria-label={i.done ? '重新打开待办' : '完成待办'}
                onClick={() =>
                  act(async () => {
                    await p.change({ action: 'toggle', ...ref(i) })
                  })
                }
              >
                {i.done ? <CircleCheck /> : <Circle />}
              </button>
            )}
            <div className={i.done ? 'is-done' : ''}>{i.text}</div>
          </div>
          <div className="memory-actions">
            {i.origins?.length ? (
              <button
                className="memory-source"
                onClick={() => setOriginal(i.origins!.map((o) => o.title + '\n' + (o.text ?? i.text)).join('\n\n'))}
              >
                来自 {i.origins.length === 1 ? i.origins[0]!.title : i.origins.length + ' 处来源'}
              </button>
            ) : i.source ? (
              <button
                className="memory-source"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    try {
                      await showSource(i.source!)
                    } catch {
                      setOriginal(i.source!.title + ' · 原消息不可用，以下是首次保存的内容\n' + (i.savedText ?? i.text))
                    }
                  })
                }
                title={i.source.user ? '查看原消息' : '查看原回复'}
              >
                来自 {i.source.title || '对话'}
              </button>
            ) : (
              <small>手动添加</small>
            )}
            {i.kind === 'todo' && !i.done && (
              <button disabled={busy} onClick={() => setSchedule(i)}>
                排进日历
              </button>
            )}
            {p.muted.includes(i.id) ? (
              <button disabled={busy} onClick={() => act(() => p.mute(i.id, false))}>
                恢复本对话使用
              </button>
            ) : (
              <button
                disabled={busy || p.selected.includes(i)}
                onClick={() =>
                  act(async () => {
                    p.attach(i)
                    back()
                  })
                }
              >
                {p.selected.includes(i) ? '已附带' : '引用一次'}
              </button>
            )}
            <button
              disabled={busy}
              aria-label="编辑记忆"
              title="编辑"
              onClick={() => p.setEditor({ draft: { text: i.text, kind: i.kind, pinned: i.pinned }, item: i })}
            >
              <Pencil />
            </button>
            <button
              disabled={busy}
              aria-label="删除记忆"
              title="删除"
              onClick={() => {
                setFailure('')
                setDeleting(i)
              }}
            >
              <Trash2 />
            </button>
          </div>
        </div>
      ))}
      {matches.length > limit && <button onClick={() => setLimit(limit + 40)}>加载更多</button>}
      {original && (
        <Sheet title="来源消息" close={() => setOriginal(undefined)}>
          <div className="memory-original">{original}</div>
        </Sheet>
      )}
      {deleting && (
        <Sheet title="删除这条记忆？" close={() => setDeleting(undefined)} busy={busy}>
          <p>删除后不再附带。原对话、已发出的内容和模型历史不会一同删除。</p>
          {failure && <p role="alert">{failure}</p>}
          <footer>
            <button disabled={busy} onClick={() => setDeleting(undefined)}>
              取消
            </button>
            <button
              className="memory-primary"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await p.change({ action: 'delete', ...ref(deleting) })
                  setDeleting(undefined)
                })
              }
            >
              确认删除
            </button>
          </footer>
        </Sheet>
      )}
    </section>
  )
}

export function MemoryReferences({ personal: p, refs }: { personal: Personal; refs: PersonalRef[] | undefined }) {
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  if (!p.enabled || !p.loaded || !refs?.length) return null
  return (
    <details className="memory-references">
      <summary>本条使用的个人记忆</summary>
      <p>这些内容已随本轮请求发送，无法撤回。下方操作只影响之后的消息。</p>
      {refs.map((r) => {
        const item = p.items.find((i) => i.id === r.id)
        const muted = p.muted.includes(r.id)
        return (
          <div key={r.id}>
            <p>
              {!item ? '记忆已删除' : item.version !== r.version ? '记忆已修改，当前内容为 ' + item.text : item.text}
            </p>
            {item && (
              <>
                {p.selected.includes(item) && <button onClick={() => p.skip(item)}>下条移除</button>}
                <button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true)
                    setFailure('')
                    try {
                      await p.mute(r.id, !muted)
                    } catch (e) {
                      setFailure(message(e))
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  {muted ? '恢复本对话使用' : '本对话不再使用'}
                </button>
              </>
            )}
          </div>
        )
      })}
      {failure && <p role="alert">{failure}</p>}
    </details>
  )
}
