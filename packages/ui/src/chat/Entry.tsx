import type { ReactNode } from 'react'
import type { CodexEntry } from '@aria/contracts'
import { Answer } from '../Answer'
import { display } from '../trace/display'

export function Entry({
  entry: e,
  turn = e.id,
  remember,
  actions,
}: {
  actions?: ReactNode
  entry: CodexEntry
  turn?: string
  remember: (() => void) | undefined
}) {
  if (e.kind === 'user')
    return (
      <>
        <div className="user" data-turn={turn}>
          <p>
            {e.title && <small>{e.title} · </small>}
            {e.text}
          </p>
        </div>
        {actions}
      </>
    )
  if (e.kind === 'answer')
    return <Answer actions={actions} remember={remember} text={e.text} streaming={e.status === 'inProgress'} />
  if (e.kind === 'notice') return <p className="agent-notice">{e.title === '模型切换' ? display(e.text) : e.text}</p>
  if (e.kind === 'plan')
    return (
      <div className="agent-proposal">
        <Answer remember={remember} text={e.text} streaming={e.status === 'inProgress'} />
      </div>
    )
  return null
}
