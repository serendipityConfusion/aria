import { useEffect, useState } from 'react'
import { ChevronRight, ListChecks, MessageCircle, Terminal, Workflow } from 'lucide-react'
import type { ConversationItem } from '@aria/contracts'
import { RunControls, useRuns } from './RunCenter'
import { ShellJobs } from './ShellJobs'
import { matchTask, taskStates, type TaskFilter, type TaskItem } from './task-items'
import { localCore, remote } from '../api'

export function TaskList({
  active,
  tasks,
  items,
  error,
  refresh,
  open,
  select,
  permissions,
}: {
  active: boolean
  tasks: TaskItem[]
  items: ConversationItem[]
  error: string
  refresh: () => void
  open: (task: TaskItem) => void
  select: (id: string) => void
  permissions: () => void
}) {
  const local = localCore && !remote
  const queue = useRuns(local && active)
  const [filter, choose] = useState<TaskFilter>('全部')
  const [query, search] = useState('')
  useEffect(() => {
    if (!active) return
    refresh()
    const timer = window.setInterval(refresh, 4000)
    return () => clearInterval(timer)
  }, [active, refresh])
  if (!active) return null
  const running = new Map(queue.rows.map((row) => [row.conversationId, row]))
  const rows = [...tasks]
  // The scheduler can report a new job before its conversation summary arrives.
  for (const job of queue.rows) {
    if (!tasks.some((row) => row.conversation === job.conversationId))
      rows.unshift({
        source: '对话',
        id: job.conversationId,
        conversation: job.conversationId,
        title: items.find((i) => i.conversationId === job.conversationId)?.title || '本机任务',
        state: job.paused ? '待处理' : '运行中',
        detail: job.paused || '运行中',
        updated: 0,
      })
  }
  const shown = rows.filter((row) => matchTask(row, filter, query))
  return (
    <>
      <div className="task-toolbar">
        <input
          type="search"
          aria-label="搜索任务"
          placeholder="搜索任务名称或状态"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <div role="group" aria-label="筛选任务状态">
          {taskStates.map((state) => {
            const count = rows.filter((row) => matchTask(row, state, query)).length
            if (!count && filter !== state && (state === '失败' || state === '已取消')) return null
            return (
              <button key={state} aria-label={state} aria-pressed={filter === state} onClick={() => choose(state)}>
                {state}
                <span>{count}</span>
              </button>
            )
          })}
        </div>
      </div>
      <small>每个对话显示最近一项任务{local && '，多步骤任务按整项显示'}。</small>
      {error && <p role="alert">{error}</p>}
      <nav aria-label="任务列表" className="task-list">
        {!shown.length && (
          <div className="task-empty">
            <ListChecks />
            {query || filter !== '全部' ? '没有匹配的任务' : '还没有任务，开始对话后可在这里查看进度。'}
          </div>
        )}
        {shown.map((row) => {
          const Icon = row.source === 'Codex' ? Terminal : row.source === '多步骤' ? Workflow : MessageCircle
          const job = row.conversation ? running.get(row.conversation) : undefined
          return (
            <div key={row.source + row.id} className="task-row">
              <button className="task-link" onClick={() => open(row)}>
                <Icon />
                <span>
                  <strong>{row.title}</strong>
                  <small>
                    {row.source} · <span data-attention={row.state === '待处理'}>{row.detail}</span>
                    {row.archived ? ' · 已归档' : ''}
                  </small>
                </span>
                <ChevronRight />
              </button>
              {job && (
                <RunControls
                  key={job.taskId}
                  row={job}
                  refresh={(next) => {
                    queue.refresh(next)
                    refresh()
                  }}
                />
              )}
            </div>
          )
        })}
      </nav>
      {local && (filter === '全部' || filter === '运行中') && !query && <ShellJobs items={items} select={select} />}
      {!remote && (
        <button className="task-permissions" onClick={permissions}>
          授权记录与撤销
        </button>
      )}
    </>
  )
}
