import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

export function CopyButton({ label, text }: { label: string; text: string }) {
  const [status, setStatus] = useState('')
  const timer = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('已复制')
    } catch {
      setStatus(label === '复制回复' ? '请选中回复后手动复制' : '请选中文字手动复制')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setStatus(''), 2400)
  }
  return (
    <button type="button" title={label} aria-label={label} onClick={() => void copy()}>
      {status === '已复制' ? <Check /> : <Copy />}
      <span role="status">{status}</span>
    </button>
  )
}
