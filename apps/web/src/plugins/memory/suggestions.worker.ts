import type { PersonalItem } from '@aria/contracts'
import { relatedPersonal } from '@aria/contracts/personal'

let items: PersonalItem[] = []
self.onmessage = ({ data }) => {
  if (data.items) {
    items = data.items
    // Build the weakly held term cache before the first keystroke.
    relatedPersonal(items, '本地预热', { limit: 0 })
    return
  }
  const ids = relatedPersonal(items, data.text, { exclude: data.exclude }).map((hit) => hit.item.id)
  self.postMessage({ ids, request: data.request })
}
