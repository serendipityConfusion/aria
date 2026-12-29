import { useEffect, useState } from 'react'
import { api } from '../api'

type Progress = { taskId: string; callId: string; elapsedMs: number; timeoutMs: number; stdout: string; stderr: string }
export function ShellProgress({ id, taskId, callId }: { id: string; taskId: string; callId: string }) {
  const [live, setLive] = useState<Progress | null>(null)
  useEffect(() => {
    let closed = false
    let timer: number
    async function poll() {
      const current = await api<Progress | null>('conversations/' + encodeURIComponent(id) + '/shell').catch(() => null)
      if (closed) return
      setLive(current?.taskId === taskId && current.callId === callId ? current : null)
      timer = window.setTimeout(poll, 600)
    }
    void poll()
    return () => {
      closed = true
      window.clearTimeout(timer)
    }
  }, [id, taskId, callId])
  if (!live) return null
  return (
    <section className="approval shell-progress" aria-label="Shell 运行进度" aria-live="off">
      <strong>
        本机 Shell · {Math.floor(live.elapsedMs / 1000)} / {live.timeoutMs / 1000} 秒
      </strong>
      <progress value={live.elapsedMs} max={live.timeoutMs} aria-label="已用时间" />
      {live.stdout && (
        <>
          <small>标准输出 · 末尾</small>
          <pre>{live.stdout}</pre>
        </>
      )}
      {live.stderr && (
        <>
          <small>错误输出 · 末尾</small>
          <pre>{live.stderr}</pre>
        </>
      )}
    </section>
  )
}
