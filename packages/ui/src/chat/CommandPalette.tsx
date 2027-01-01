import { useHistorySearch } from './useHistorySearch'
import { useEffect, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import type { ConversationItem, CodexSummary } from '@aria/contracts'
import { matchTask, taskStates, type TaskItem } from './task-items'
import { backdrop, composing } from '../dialog'
import { templates, visibleHistory } from './efficiency'
import './commands.css'

type Entry = { label: string; hint: string; run: () => void; disabled?: boolean }
const tabs = ['命令', '对话', '正文', '模板', '任务'] as const
type Tab = (typeof tabs)[number]
export function CommandPalette({
  items,
  agents,
  tasks,
  actions,
  select,
  openTask,
  append,
  blocked,
  close,
  refresh,
}: {
  items: ConversationItem[]
  agents: CodexSummary[]
  tasks: TaskItem[]
  actions: Entry[]
  select: (id: string, agent: boolean, query?: string) => void
  openTask: (row: TaskItem) => void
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
    if (tab !== '任务') return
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
  const taskEntries = tasks
    .filter((row) => matchTask(row, filter, query))
    .map((row) => ({
      label: row.title,
      hint: row.source + ' · ' + row.detail + (row.archived ? ' · 已归档' : ''),
      run: () => openTask(row),
    }))
  const term = query.trim().toLowerCase()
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
      : (tab === '任务'
          ? taskEntries
          : tab === '对话'
            ? conversations
            : tab === '模板'
              ? prompts
              : [...actions, ...prompts, ...conversations]
        ).filter((item) => tab === '任务' || item.label.toLowerCase().includes(term))
  const active = Math.min(index, list.length - 1)
  function dismiss() {
    dialog.current?.close()
    close()
  }
  function execute(item: Entry) {
    if (item.disabled) return
    dismiss()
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
      {tab === '任务' && (
        <label>
          按状态定位任务
          <select
            aria-label="筛选任务状态"
            value={filter}
            onChange={(e) => {
              filterBy(e.target.value)
              move(0)
            }}
          >
            {taskStates.map((s) => (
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
            <p role="status">{tab === '任务' ? '暂无匹配的任务' : '没有匹配的结果'}</p>
          )}
      </div>
    </dialog>
  )
}
