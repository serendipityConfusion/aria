import { Output } from './chat/Output'
import type { ReactNode } from 'react'
import { CopyButton } from './CopyButton'
import { Bookmark } from 'lucide-react'
import { Markdown } from './Markdown'

export function Answer({
  findId,
  text,
  streaming = false,
  remember,
  actions,
}: {
  actions?: ReactNode
  findId?: string
  text: string
  streaming?: boolean
  remember?: (() => void) | undefined
}) {
  return (
    <div
      data-find={findId}
      className={streaming ? 'answer streaming' : 'answer'}
      aria-label={streaming ? '正在生成回复' : undefined}
      aria-busy={streaming}
    >
      <img src="./aria.svg" alt="Aria" />
      <div>
        {text.length > 24000 ? (
          <>
            {!streaming && <small>长回复按纯文本分页，复制可获取完整原文。</small>}
            <Output text={text} live={streaming} />
          </>
        ) : (
          <Markdown text={text} streaming={streaming} />
        )}
        {!streaming && (
          <div className="message-actions" role="group" aria-label="回复操作">
            <CopyButton label="复制回复" text={text} />
            {actions}
            {remember && text.trim() && (
              <button className="memory-save" title="保存到个人记忆" aria-label="保存到个人记忆" onClick={remember}>
                <Bookmark />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
