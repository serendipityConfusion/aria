import { uiHost } from './host'
import type { TimelineEvent, LocalModelNotice, AnswerPreview } from '@aria/contracts'
import { api, scoped } from './api'

type Batch = { page: TimelineEvent[]; notices: LocalModelNotice[]; preview: AnswerPreview | null; mark: string }
type Stream = {
  onopen: (() => void) | null
  onerror: (() => void) | null
  onmessage: ((e: MessageEvent) => void) | null
  addEventListener: (type: string, listener: (e: MessageEvent) => void) => void
  close: () => void
}

export function conversationEvents(url: string, after: number): Stream {
  const { events } = uiHost()
  if (events) return events(scoped(url + '/events?after=' + after)) as Stream
  let closed = false,
    mark = ''
  const listeners = new Map<string, (e: MessageEvent) => void>()
  const stream: Stream = {
    onopen: null,
    onerror: null,
    onmessage: null,
    addEventListener: (name, fn) => listeners.set(name, fn),
    close() {
      closed = true
      listeners.clear()
    },
  }
  async function poll() {
    while (!closed) {
      try {
        const result = await api<Batch>(url + '/poll', { after, mark })
        if (closed) return
        if (!mark) stream.onopen?.()
        for (const event of result.page) {
          after = event.seq
          stream.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event), lastEventId: String(after) }))
        }
        for (const notice of result.notices)
          listeners.get('model.local')?.(new MessageEvent('model.local', { data: JSON.stringify(notice) }))
        if (mark !== result.mark) {
          mark = result.mark
          listeners.get('answer.preview')?.(
            new MessageEvent('answer.preview', { data: JSON.stringify(result.preview) }),
          )
        }
        if (result.notices.length || result.preview) await new Promise((resolve) => setTimeout(resolve, 40))
      } catch {
        if (closed) return
        stream.onerror?.()
        if (!closed) await new Promise((resolve) => setTimeout(resolve, 1200))
      }
    }
  }
  void poll()
  return stream
}
