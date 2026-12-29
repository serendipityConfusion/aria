import { useEffect, useState } from 'react'
import type { ConversationItem, ShellJob } from '@aria/contracts'
import { api } from '../api'

export function ShellJobs({ items, select }: { items: ConversationItem[]; select: (id: string) => void }) {
  const [jobs, set] = useState<ShellJob[]>([])
  useEffect(() => {
    let disposed = false
    let timer: number
    async function refresh() {
      const rows = await api<ShellJob[]>('shell/jobs').catch(() => [])
      if (disposed) return
      set(Array.isArray(rows) ? rows : [])
      timer = window.setTimeout(refresh, 1500)
    }
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [])
  if (!jobs.length) return null
  return (
    <section aria-label="后台命令">
      <strong>后台命令 · {jobs.length}</strong>
      {jobs.map((job) => (
        <button key={job.callId} onClick={() => select(job.conversationId)}>
          <span>{items.find((i) => i.conversationId === job.conversationId)?.title ?? '本机 Shell'}</span>
          <small>
            {Math.floor(job.elapsedMs / 1000)} / {job.timeoutMs / 1000} 秒 · 查看输出或停止
          </small>
        </button>
      ))}
    </section>
  )
}
