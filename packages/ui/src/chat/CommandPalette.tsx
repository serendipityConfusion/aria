import { useHistorySearch } from './useHistorySearch'
import { useEffect, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import type { ConversationItem, CodexSummary } from '@aria/contracts'
import type { Board } from '@aria/contracts/workflows'
import { backdrop, composing } from '../dialog'
import { templates, visibleHistory } from './efficiency'
import './commands.css'

type Entry = { label: string; hint: string; run: () => void; disabled?: boolean }
const tabs = ['命令', '对话', '正文', '模板', '后台任务'] as const
type Tab = (typeof tabs)[number]
const states = ['全部', '运行中', '待处理', '已完成', '失败', '已取消']
function status(row: ConversationItem | CodexSummary) {
  if ('id' in row) {
    if (row.waiting || row.status === 'interrupted') return '待处理'
    if (row.status === 'idle') return ''
    return row.status === 'completed' ? '已完成' : row.status === 'failed' ? '失败' : '运行中'
  }
  if (row.attention === 'retry' || row.latestTask === 'failed') return '失败'
  if (row.attention) return '待处理'
  return row.latestTask
    ? { running: '运行中', completed: '已完成', cancelled: '已取消', waiting_input: '待处理' }[row.latestTask]
    : ''
}
export function CommandPalette({
  items,
  agents,
  board,
  actions,
  select,
  flows,
  append,
  blocked,
  close,
  refresh,
}: {
  items: ConversationItem[]
  agents: CodexSummary[]
  board: Board | undefined
  actions: Entry[]
  select: (id: string, agent: boolean, query?: string) => void
  flows: (id: string) => void
  append: (text: string) => void
  blocked: string
  close: () => void
  refresh: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const body = useHistorySearch()
  const [query, search] = useState('')
  const [tab, set] = useState<Tab>('命令')
  const [filter, filterBy] = useState('全部')
  const [index, move] = useState(0)
  useEffect(() => {
    dialog.current?.showModal()
    field.current?.focus()
  }, [])
  useEffect(() => {
    refresh()
    if (tab !== '后台任务') return
    const timer = setInterval(refresh, 4000)
    return () => clearInterval(timer)
  }, [tab, refresh])
  function change(next: Tab) {
    body.reset()
    set(next)
    search('')
    move(0)
    field.current?.focus()
  }
  const history = visibleHistory([...items, ...agents]).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
  const conversations = history.map((row) => ({
    label: row.title,
    hint: ('id' in row ? 'Codex' : '对话') + (row.archived ? ' · 已归档' : ''),
    run: () => select('id' in row ? row.id : row.conversationId, 'id' in row),
  }))
  const prompts = templates.map(([label, text]) => ({
    label,
    hint: blocked || '追加到草稿',
    disabled: !!blocked,
    run: () => append(text),
  }))
  const tasks = history.flatMap((row, i) => {
    const state = status(row)
    const item = conversations[i]!
    return state ? [{ ...item, state, hint: item.hint + ' · ' + state }] : []
  })
  for (const run of board?.runs ?? []) {
    const state =
      run.status === 'done'
        ? '已完成'
        : run.status === 'queued' || (run.status === 'running' && !run.reason)
          ? '运行中'
          : '待处理'
    tasks.push({ label: run.template.name, state, hint: '工作流 · ' + state, run: () => flows(run.id) })
  }
  const term = query.trim().toLowerCase()
  const tasksEntry = { label: '后台任务', hint: '查看进度与结果', run: () => change('后台任务') }
  const progress = body.state
  const hits = progress?.hits ?? []
  const more = !!progress && !progress.error && progress.done < progress.items.length
  const list: Entry[] =
    tab === '正文'
      ? hits.map(({ item, count }) => ({
          label: item.title,
          hint: ('id' in item ? 'Codex' : '对话') + (item.archived ? ' · 已归档' : '') + ' · ' + count + ' 条消息',
          run: () => select('id' in item ? item.id : item.conversationId, 'id' in item, query.trim()),
        }))
      : (tab === '后台任务'
          ? tasks.filter((t) => filter === '全部' || filter === t.state)
          : tab === '对话'
            ? conversations
            : tab === '模板'
              ? prompts
              : [...actions, tasksEntry, ...prompts, ...conversations]
        ).filter((item) => item.label.toLowerCase().includes(term))
  const active = Math.min(index, list.length - 1)
  function dismiss() {
    dialog.current?.close()
    close()
  }
  function execute(item: Entry) {
    if (item.disabled) return
    if (item !== tasksEntry) dismiss()
    item.run()
  }
  return (
    <dialog
      ref={dialog}
      className="command-palette"
      aria-label="命令面板"
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
      onClick={(e) => {
        if (backdrop(e)) dismiss()
      }}
    >
      <div className="command-search">
        <Search />
        <input
          ref={field}
          aria-description={
            list[active]
              ? list[active].label + ' · ' + list[active].hint
              : tab === '正文'
                ? '输入关键词，按 Enter 搜索正文'
                : '没有匹配的结果'
          }
          aria-label="搜索命令或对话"
          placeholder={tab === '命令' ? '搜索操作、模板或对话标题' : '搜索' + tab}
          maxLength={tab === '正文' ? 200 : undefined}
          spellCheck={false}
          autoComplete="off"
          value={query}
          onChange={(e) => {
            body.reset()
            search(e.target.value)
            move(0)
          }}
          onKeyDown={(e) => {
            if (composing(e.nativeEvent)) return
            if (tab === '正文' && e.key === 'Enter' && !progress) {
              e.preventDefault()
              void body.run(query, history)
              return
            }
            if (!list.length) return
            if (e.key === 'Enter') {
              e.preventDefault()
              if (list[active]) execute(list[active])
              return
            }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            e.preventDefault()
            const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
            move(next)
            dialog.current?.querySelectorAll('.command-list button')[next]?.scrollIntoView({ block: 'nearest' })
          }}
        />
        <button aria-label="关闭命令面板" onClick={dismiss}>
          <X />
        </button>
      </div>
      <div className="command-tabs">
        {tabs.map((t) => (
          <button key={t} aria-pressed={tab === t} onClick={() => change(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === '正文' && (
        <div className="history-search">
          <span role={progress?.error ? 'alert' : 'status'}>
            {progress?.error ??
              (!progress
                ? '搜索当前助手的最近和已归档对话，每批 20 个。'
                : (progress.busy ? '正在搜索 ' : more ? '已搜索 ' : '搜索完成 ') +
                  progress.done +
                  ' / ' +
                  progress.items.length +
                  ' · ' +
                  hits.length +
                  ' 个匹配' +
                  (progress.partial ? ' · ' + progress.partial + ' 个记录不完整' : '') +
                  (progress.failed ? ' · ' + progress.failed + ' 个读取失败' : ''))}
          </span>
          <button
            disabled={!query.trim()}
            onClick={() => {
              if (progress?.busy) body.reset()
              else {
                if (!more) move(0)
                void body.run(query, history, more)
              }
              field.current?.focus()
            }}
          >
            {progress?.busy ? '取消搜索' : more ? '继续搜索' : progress ? '重新搜索' : '搜索正文'}
          </button>
        </div>
      )}
      {tab === '后台任务' && (
        <label>
          每个对话的最近任务及工作流
          <select
            aria-label="筛选任务状态"
            value={filter}
            onChange={(e) => {
              filterBy(e.target.value)
              move(0)
            }}
          >
            {states.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
      <div className="command-list" key={tab + query + filter}>
        {list.map((item, i) => (
          <button key={i} disabled={item.disabled} data-active={active === i} onClick={() => execute(item)}>
            <span>{item.label}</span>
            <small>{item.hint}</small>
            {tab === '正文' && hits[i] && (
              <span className="history-excerpt">
                {hits[i].before}
                <mark>{hits[i].match}</mark>
                {hits[i].after}
              </span>
            )}
          </button>
        ))}
        {!list.length &&
          (tab !== '正文' ||
            (progress && !progress.error && !progress.busy && !more && progress.done > progress.failed)) && (
            <p role="status">{tab === '后台任务' ? '暂无匹配的任务' : '没有匹配的结果'}</p>
          )}
      </div>
    </dialog>
  )
}
