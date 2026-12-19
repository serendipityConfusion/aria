import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Activity, X } from 'lucide-react'

export function ActivityTrigger({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <button
      className="activity-trigger"
      aria-label="会话活动"
      title="会话活动"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={toggle}
    >
      <Activity />
      <span>会话活动</span>
    </button>
  )
}

export function ActivityPanel({
  title,
  filters,
  close,
  pending,
  children,
}: {
  title: string
  pending?: boolean
  filters: readonly string[]
  close: () => void
  children: (filter: string) => ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState('全部')
  useLayoutEffect(() => {
    const panel = dialog.current!
    const wide = matchMedia('(min-width: 1024px)')
    const layout = () => {
      panel.close()
      // 侧栏模式允许直接切换会话，不抢走输入框焦点。
      if (wide.matches) panel.open = true
      else panel.showModal()
    }
    layout()
    wide.addEventListener('change', layout)
    return () => wide.removeEventListener('change', layout)
  }, [])
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !document.querySelector('dialog:modal')) close()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [close])
  // 原生 close 事件异步触发，必须在切换会话前同步收起面板。
  function dismiss() {
    dialog.current?.close()
    close()
  }
  return (
    <dialog
      ref={dialog}
      className="activity-panel"
      aria-labelledby="activity-heading"
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) dismiss()
      }}
    >
      <div className="activity-heading">
        <h2 id="activity-heading">
          <Activity />
          会话活动
        </h2>
        <button aria-label="关闭会话活动" onClick={dismiss}>
          <X />
        </button>
      </div>
      <p className="activity-title" title={title}>
        {title}
      </p>
      <div className="activity-filters" role="group" aria-label="筛选会话活动">
        {filters.map((kind) => (
          <button
            key={kind}
            aria-pressed={filter === kind}
            onClick={() => {
              setFilter(kind)
              if (list.current) list.current.scrollTop = 0
            }}
          >
            {kind}
          </button>
        ))}
      </div>
      {pending && (
        <button className="activity-return" onClick={dismiss}>
          返回对话处理待确认操作
        </button>
      )}
      <div className="activity-body" ref={list}>
        {children(filter)}
      </div>
    </dialog>
  )
}
