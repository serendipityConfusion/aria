import { useEffect, useState } from 'react'
import { api } from '../api'
import { display } from '../trace/display'
import { Output } from './Output'

// Read the authorized receipt only when expanded. Never dispatch the command again.
export function CommandReceipt({
  id,
  commandId,
  expanded,
  trace = false,
}: {
  id: string
  commandId: string
  expanded: boolean
  trace?: boolean
}) {
  const path = 'conversations/' + encodeURIComponent(id) + '/commands/' + encodeURIComponent(commandId) + '/receipt'
  const [receipt, setReceipt] = useState<{ path: string; output: string }>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const output = receipt?.path === path ? receipt.output : undefined
  useEffect(() => {
    if (!expanded || output !== undefined) return
    let disposed = false
    setFailed(false)
    void api<{ output: string }>(path, {}).then(
      (next) => {
        if (!disposed) setReceipt({ path, output: trace ? display(next.output) : next.output })
      },
      () => {
        if (!disposed) setFailed(true)
      },
    )
    return () => {
      disposed = true
    }
  }, [expanded, output, path, trace, attempt])
  if (!expanded) return null
  return failed ? (
    <p role="alert">
      无法读取回执，请检查当前任务和目录授权。
      <button type="button" onClick={() => retry((n) => n + 1)}>
        重新读取回执
      </button>
    </p>
  ) : (
    <Output text={output ?? '正在读取回执…'} />
  )
}
