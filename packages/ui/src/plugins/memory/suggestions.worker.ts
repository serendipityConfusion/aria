import type { PersonalItem } from '@aria/contracts'
import { draftSearch } from '@aria/contracts/retrieval'

let items: PersonalItem[] = []
let active: AbortController | undefined
self.onmessage = ({ data }) => {
  active?.abort()
  active = new AbortController()
  const { signal } = active
  if (data.items) {
    items = data.items
    // Build the weakly held term cache before the first keystroke.
    void draftSearch.search(items, '本地预热', { signal }).catch(() => {})
    return
  }
  void draftSearch.search(items, data.text, { exclude: data.exclude, signal }).then(
    (hits) => self.postMessage({ refs: hits.map(({ id, version }) => ({ id, version })), request: data.request }),
    () => {
      if (!signal.aborted) self.postMessage({ failed: true, request: data.request })
    },
  )
}
