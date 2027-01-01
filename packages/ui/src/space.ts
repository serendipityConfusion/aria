// The Mac webview stays on its original document. Keep the current
// chat and assistant in the URL, and keep draft text out of history entirely.
import { localCore, remote } from './api'
import { hasNativeSettings } from './desktop-settings'
export type SpacePage =
  | 'settings'
  | 'usage'
  | 'personal'
  | 'workspace'
  | 'models'
  | 'devices'
  | 'connection'
  | 'about'
  | 'plugins'
  | 'resources'
  | 'mcp'
  | 'extensions'
export function currentPage(): SpacePage | null {
  const params = new URLSearchParams(location.search)
  const page = params.get('page')
  const tab = params.get('tab')
  if (localCore && !remote && page === 'plugins' && (tab === 'mcp' || tab === 'extensions')) return tab
  // Old bookmarks open the nested catalog. Account workspaces cannot access local resources.
  if (page === 'library' || (page === 'plugins' && params.get('tab') === 'resources'))
    return remote ? 'plugins' : 'resources'
  if (localCore && page === 'workspace') return 'workspace'
  if (remote && page && page !== 'plugins') return 'workspace'
  if (localCore && page === 'models' && tab === 'workspace') return 'workspace'
  if (localCore && page === 'usage') return 'usage'
  if (localCore && page === 'personal') return 'personal'
  if (hasNativeSettings() && (page === 'connection' || page === 'about')) return page
  if (page === 'settings') return 'settings'
  return page === 'models' || page === 'devices' || page === 'plugins' ? page : null
}

export function spaceUrl(page: SpacePage | null) {
  const url = new URL(location.href)
  if (page === 'resources' || page === 'mcp' || page === 'extensions') {
    url.searchParams.set('page', 'plugins')
    url.searchParams.set('tab', page)
  } else {
    url.searchParams.delete('tab')
    if (page) url.searchParams.set('page', page)
    else url.searchParams.delete('page')
  }
  return url.pathname + url.search
}

export function pushPage(page: SpacePage) {
  const current = currentPage()
  if (current === page) return
  // Only rewind entries created from a chat in this tab. A direct link has no
  // originating chat entry, even when the browser has an earlier site in history.
  const depth = current ? history.state?.spaceDepth : 0
  history.pushState({ spaceDepth: typeof depth === 'number' ? depth + 1 : null }, '', spaceUrl(page))
}

export function returnToChat() {
  const depth = history.state?.spaceDepth
  if (Number.isSafeInteger(depth) && depth > 0 && depth < history.length) {
    history.go(-depth)
    return
  }
  history.replaceState(null, '', spaceUrl(null))
}
