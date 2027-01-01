import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2, Minus, Plus, X } from 'lucide-react'
import { CopyButton } from '../CopyButton'
import { backdrop } from '../dialog'
import { saveDiagram } from './export'
import type { Diagram } from './render'
import { useDiagramZoom } from './useDiagramZoom'
import './diagrams.css'

// Restrict input before Mermaid creates its temporary measurement DOM. A model
// cannot override config, bind actions or make the renderer fetch resources.
function issue(source: string) {
  if (!source.trim()) return '图表内容为空'
  if (source.length > 16000 || source.split('\n').length > 500) return '图表过大'
  if (
    /%%\s*\{|^\s*---\s*$|(?:^|;)\s*(?:click|link|links|callback)\s|\b(?:img|image|icon|href|src)\s*:|\burl\s*\(|@import|(?:https?|data|javascript|file):|<(?!br\s*\/?>)\/?[a-z][^>]*>/im.test(
      source,
    )
  )
    return '图表含配置、交互或外部资源，已停用预览'
  return ''
}

function Export({ diagram }: { diagram: Diagram }) {
  const [busy, setBusy] = useState(false)
  const [message, notify] = useState('')
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => notify(''), 2400)
    return () => clearTimeout(timer)
  }, [message])
  async function save(format: 'png' | 'svg') {
    setBusy(true)
    notify('')
    try {
      if (await saveDiagram(diagram, format)) notify('已导出 ' + format.toUpperCase())
    } catch {
      notify('导出失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {(['svg', 'png'] as const).map((format) => (
        <button
          key={format}
          type="button"
          disabled={busy}
          aria-label={'导出 ' + format.toUpperCase()}
          title={'导出 ' + format.toUpperCase()}
          onClick={() => void save(format)}
        >
          {format.toUpperCase()}
        </button>
      ))}
      {message && <small role="status">{message}</small>}
    </>
  )
}

function Viewer({ diagram, close }: { diagram: Diagram; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { pane, image, scale, zoom } = useDiagramZoom()
  const [fit, setFit] = useState(1)
  const drag = useRef<{ id: number; x: number; y: number } | undefined>(undefined)
  useLayoutEffect(() => {
    dialog.current?.showModal()
    const container = pane.current!
    function measure() {
      setFit(Math.min(1, (container.clientWidth - 32) / diagram.width, (container.clientHeight - 32) / diagram.height))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [diagram, pane])
  const size = Math.max(1, Math.round(diagram.width * fit * scale))
  return createPortal(
    <dialog
      className="diagram-viewer"
      ref={dialog}
      aria-label="Mermaid 图表预览"
      onClose={(e) => {
        // The viewer can be opened inside the task dialog. React portals bubble close.
        e.stopPropagation()
        close()
      }}
      onClick={(e) => {
        if (backdrop(e)) dialog.current?.close()
      }}
    >
      <div className="diagram-tools">
        <button aria-label="缩小" disabled={scale <= 0.5} onClick={() => zoom(scale / 1.5)}>
          <Minus />
        </button>
        <span className="diagram-scale" title="相对适应窗口的大小">
          {Math.round(scale * 100)}%
        </span>
        <button aria-label="放大" disabled={scale >= 16} onClick={() => zoom(scale * 1.5)}>
          <Plus />
        </button>
        <button onClick={() => zoom(1)} title="适应窗口">
          适应窗口
        </button>
        <span className="diagram-hint">双指捏合缩放 · 滑动平移</span>
        <Export diagram={diagram} />
        <button aria-label="关闭图表" onClick={() => dialog.current?.close()}>
          <X />
        </button>
      </div>
      <div
        className="diagram-pane"
        ref={pane}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.pointerType === 'touch') return
          const node = e.currentTarget
          node.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, x: node.scrollLeft + e.clientX, y: node.scrollTop + e.clientY }
        }}
        onPointerMove={(e) => {
          const pos = drag.current
          if (pos?.id === e.pointerId) e.currentTarget.scrollTo(pos.x - e.clientX, pos.y - e.clientY)
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        <img ref={image} src={diagram.src} alt="Mermaid 图表" width={size} draggable={false} />
      </div>
    </dialog>,
    document.body,
  )
}

export function Mermaid({ source }: { source: string }) {
  const [code, showCode] = useState(false)
  const [expanded, expand] = useState(false)
  const [error, fail] = useState('')
  const [diagram, set] = useState<Diagram>()
  useEffect(() => {
    const problem = issue(source)
    if (problem) {
      fail(problem)
      return
    }
    let job: AbortController
    function draw() {
      job?.abort()
      const { signal } = (job = new AbortController())
      fail('')
      void import('./render')
        .then(({ renderDiagram }) => renderDiagram(source, signal))
        .then(
          (next) => {
            if (!signal.aborted) set(next)
          },
          () => {
            if (!signal.aborted) fail('无法渲染图表，请检查 Mermaid 语法')
          },
        )
    }
    draw()
    const observer = new MutationObserver(draw)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      job.abort()
      observer.disconnect()
    }
  }, [source])
  return (
    <div className="diagram">
      <div className="diagram-tools">
        <strong>Mermaid</strong>
        {diagram && (
          <>
            <button type="button" onClick={() => showCode(!code)}>
              {code ? '图表' : '源码'}
            </button>
            <button type="button" aria-label="放大图表" title="放大图表" onClick={() => expand(true)}>
              <Maximize2 />
            </button>
            <Export diagram={diagram} />
          </>
        )}
        <CopyButton label="复制图表源码" text={source} />
      </div>
      {!diagram && <small role="status">{error || '正在绘制图表…'}</small>}
      {diagram && !code ? (
        <button
          type="button"
          className="diagram-preview"
          aria-label="查看大图"
          title="点击查看大图，支持触控板双指捏合缩放"
          onClick={() => expand(true)}
        >
          <img
            src={diagram.src}
            alt="Mermaid 图表"
            onError={() => {
              set(undefined)
              fail('无法显示图表')
            }}
          />
        </button>
      ) : (
        <pre>
          <code>{source}</code>
        </pre>
      )}
      {expanded && diagram && <Viewer diagram={diagram} close={() => expand(false)} />}
    </div>
  )
}
