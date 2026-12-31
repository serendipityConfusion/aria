import { HistoryRow } from '../chat/HistoryRow'
import { Fragment, type ReactNode } from 'react'
import { Answer } from '../Answer'
import { Entry } from '../chat/Entry'
import { inChat } from '../trace/codex-chat'
import type { Transfer } from './useHandoff'

export function HandoffHistory({ transfer, summary }: { transfer: Transfer; summary: (turn: string) => ReactNode }) {
  const { timeline, incoming } = transfer
  if (!incoming?.inline) return null
  if (timeline.failed)
    return (
      <p className="agent-notice">
        交接前的记录加载失败。<button onClick={timeline.retry}>重新加载</button>
      </p>
    )
  if (timeline.loading) return <p className="agent-notice">正在读取交接前的记录…</p>
  return (
    <>
      {timeline.segments.map(({ link, id, view }) => {
        const current = link.handoffId === incoming.handoffId ? incoming : link
        return (
          <Fragment key={link.handoffId}>
            {'entries' in view
              ? view.entries.filter(inChat).map((e, i, all) => (
                  <HistoryRow
                    key={e.id}
                    findId={id + ':' + e.id}
                    defer={i < all.length - 12}
                    turn={e.kind === 'user' ? id + ':' + e.id : undefined}
                  >
                    {() => (
                      <>
                        <Entry entry={e} turn={id + ':' + e.id} remember={undefined} />
                        {e.kind === 'user' && summary(id + ':' + e.id)}
                      </>
                    )}
                  </HistoryRow>
                ))
              : view.messages.map((m, i) => (
                  <HistoryRow
                    key={m.seq}
                    findId={id + ':' + m.seq}
                    defer={i < view.messages.length - 12}
                    turn={m.role === 'user' ? id + ':' + m.seq : undefined}
                  >
                    {() =>
                      m.role === 'user' ? (
                        <Fragment key={m.seq}>
                          <div className="user" data-find={id + ':' + m.seq} data-turn={id + ':' + m.seq}>
                            <p>{m.content}</p>
                          </div>
                          {summary(id + ':' + m.seq)}
                        </Fragment>
                      ) : (
                        <Answer findId={id + ':' + m.seq} key={m.seq} text={m.content} />
                      )
                    }
                  </HistoryRow>
                ))}
            <div className="handoff-marker" role="status">
              已交接至 {current.to?.engine === 'codex' ? 'Codex' : 'Aria 直连'}
              {current.awaitingMessage &&
                current.delivery !== 'unknown' &&
                current.delivery !== 'bound' &&
                ' · 下条消息将附带摘要'}
            </div>
          </Fragment>
        )
      })}
    </>
  )
}
