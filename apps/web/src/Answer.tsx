import { useState } from 'react'
import { Bookmark, Check, Copy } from 'lucide-react'
import { Markdown } from './Markdown'

export function Answer({
  text,
  streaming = false,
  remember,
}: {
  text: string
  streaming?: boolean
  remember?: (() => void) | undefined
}) {
  const [copyState, setCopyState] = useState('')
  return (
    <div
      className={streaming ? 'answer streaming' : 'answer'}
      aria-label={streaming ? '正在生成回复' : undefined}
      aria-busy={streaming}
    >
      <img src="/aria.svg" alt="Aria" />
      <div>
        <Markdown text={text} />
        {!streaming && (
          <button
            title="复制回复"
            aria-label="复制回复"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(text)
                setCopyState('已复制')
              } catch {
                setCopyState('请选中回复后手动复制')
              }
              setTimeout(() => setCopyState(''), 2400)
            }}
          >
            {copyState === '已复制' ? <Check /> : <Copy />}
            {copyState}
          </button>
        )}
        {!streaming && remember && text.trim() && (
          <button className="memory-save" title="保存到个人记忆" aria-label="保存到个人记忆" onClick={remember}>
            <Bookmark />
          </button>
        )}
      </div>
    </div>
  )
}
